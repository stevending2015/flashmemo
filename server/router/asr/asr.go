// Package asr provides automatic speech recognition (ASR) integration for FlashMemo.
// It exposes an HTTP endpoint that transcribes audio attachments using sherpa-onnx.
package asr

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/labstack/echo/v5"
	"github.com/pkg/errors"

	"github.com/usememos/memos/internal/profile"
	"github.com/usememos/memos/server/auth"
	"github.com/usememos/memos/store"
)

// Config holds the ASR tool paths and model configuration.
type Config struct {
	// WorkerURL is the URL of the ASR worker Python service (runs on host with glibc).
	// Default: "http://172.17.0.1:5231/transcribe" (Docker bridge gateway).
	WorkerURL string

	// SherpaOnnxOffline is the path to the sherpa-onnx-offline binary (for health check only).
	SherpaOnnxOffline string

	// FFmpeg is the path to the ffmpeg binary.
	FFmpeg string

	// ModelDir is the directory containing the ONNX model and tokens.txt.
	ModelDir string

	// TokensPath is the path to the tokens.txt file.
	TokensPath string

	// ModelPath is the path to the ONNX model file.
	ModelPath string

	// ModelType is the sherpa-onnx model type: "zipformer_ctc" or "sense_voice".
	ModelType string
}

// DefaultConfig returns a Config with default paths for FlashMemo deployment.
// Uses SenseVoice Small int8 model (~228MB) with ASR worker on Docker host.
func DefaultConfig() Config {
	base := "/var/opt/memos/tools"
	return Config{
		WorkerURL:          "http://host.docker.internal:5231/transcribe", // Docker host gateway
		SherpaOnnxOffline: base + "/bin/sherpa-onnx-offline",
		FFmpeg:             base + "/bin/ffmpeg",
		ModelDir:          base + "/models/sensevoice-small",
		TokensPath:        base + "/models/sensevoice-small/tokens.txt",
		ModelPath:         base + "/models/sensevoice-small/model.int8.onnx",
		ModelType:         "sense_voice",
	}
}

// ASRService provides speech-to-text transcription via sherpa-onnx.
type ASRService struct {
	Profile       *profile.Profile
	Store         *store.Store
	Config        Config
	authenticator *auth.Authenticator
}

// NewASRService creates a new ASR service.
func NewASRService(profile *profile.Profile, store *store.Store, secret string, cfg Config) *ASRService {
	return &ASRService{
		Profile:       profile,
		Store:         store,
		Config:        cfg,
		authenticator: auth.NewAuthenticator(store, secret),
	}
}

// RegisterRoutes registers ASR endpoints on the Echo server.
// Routes are registered directly (not via Group) to avoid conflicts with SPA middleware.
func (s *ASRService) RegisterRoutes(echoServer *echo.Echo) {
	echoServer.POST("/asr/transcribe", s.transcribeHandler)
	echoServer.GET("/asr/health", s.healthHandler)
}

// TranscribeRequest is the JSON body for the transcribe endpoint.
type TranscribeRequest struct {
	// MemoName is the resource name of the memo (e.g., "memos/abc123").
	MemoName string `json:"memo_name"`
}

// TranscribeResponse is returned after a successful transcription.
type TranscribeResponse struct {
	// Content is the transcribed text.
	Content string `json:"content"`

	// Language is the detected language (e.g., "zh", "en").
	Language string `json:"language,omitempty"`
}

// transcribeHandler handles POST /api/v1/asr/transcribe.
func (s *ASRService) transcribeHandler(c *echo.Context) error {
	ctx := c.Request().Context()

	// Authenticate the request.
	user, err := s.getCurrentUser(ctx, c)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "failed to authenticate").Wrap(err)
	}
	if user == nil {
		return echo.NewHTTPError(http.StatusUnauthorized, "authentication required")
	}

	// Parse request body.
	var req TranscribeRequest
	if err := c.Bind(&req); err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, "invalid request body").Wrap(err)
	}
	if req.MemoName == "" {
		return echo.NewHTTPError(http.StatusBadRequest, "memo_name is required")
	}

	// Parse the UID from the resource name (e.g., "memos/abc123" → "abc123").
	memoUID := req.MemoName
	if after, found := strings.CutPrefix(memoUID, "memos/"); found {
		memoUID = after
	}

	// Fetch the memo by UID.
	memo, err := s.Store.GetMemo(ctx, &store.FindMemo{UID: &memoUID})
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "failed to get memo").Wrap(err)
	}
	if memo == nil {
		return echo.NewHTTPError(http.StatusNotFound, "memo not found")
	}

	// Check ownership.
	if memo.CreatorID != user.ID && user.Role != store.RoleAdmin {
		return echo.NewHTTPError(http.StatusForbidden, "not authorized to transcribe this memo")
	}

	// Find audio attachments.
	attachments, err := s.Store.ListAttachments(ctx, &store.FindAttachment{MemoID: &memo.ID})
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "failed to list attachments").Wrap(err)
	}

	if len(attachments) == 0 {
		return echo.NewHTTPError(http.StatusBadRequest, "memo has no attachments")
	}

	// Find the first audio attachment.
	var audioAttachment *store.Attachment
	for _, att := range attachments {
		if att.Type != "" && (strings.HasPrefix(att.Type, "audio/") || strings.HasPrefix(att.Type, "video/")) {
			audioAttachment = att
			break
		}
		// Also check by file extension.
		ext := strings.ToLower(filepath.Ext(att.Filename))
		if ext == ".webm" || ext == ".ogg" || ext == ".wav" || ext == ".mp3" || ext == ".m4a" || ext == ".opus" {
			audioAttachment = att
			break
		}
	}

	if audioAttachment == nil {
		return echo.NewHTTPError(http.StatusBadRequest, "memo has no audio attachment")
	}

	// Get the audio attachment with blob content.
	att, err := s.Store.GetAttachment(ctx, &store.FindAttachment{UID: &audioAttachment.UID, GetBlob: true})
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "failed to get audio attachment").Wrap(err)
	}
	if att == nil || att.Blob == nil {
		return echo.NewHTTPError(http.StatusNotFound, "audio blob not found")
	}

	// Transcribe the audio.
	content, lang, err := s.transcribeAudio(ctx, att.Blob, att.Type)
	if err != nil {
		slog.Error("ASR transcription failed", "error", err, "memo_name", req.MemoName)
		return echo.NewHTTPError(http.StatusInternalServerError, "transcription failed").Wrap(err)
	}

	// Update the memo content with the transcribed text.
	if content != "" {
		updatedMemo := &store.UpdateMemo{
			ID:      memo.ID,
			Content: &content,
		}
		if err := s.Store.UpdateMemo(ctx, updatedMemo); err != nil {
			slog.Error("failed to update memo with transcription", "error", err, "memo_name", req.MemoName)
		}
	}

	return c.JSON(http.StatusOK, TranscribeResponse{
		Content:  content,
		Language: lang,
	})
}

// healthHandler checks that the ASR tools are available.
func (s *ASRService) healthHandler(c *echo.Context) error {
	status := map[string]string{
		"sherpa-onnx": "not found",
		"ffmpeg":     "not found",
		"model":      "not found",
		"tokens":     "not found",
	}

	if path := s.Config.SherpaOnnxOffline; path != "" {
		if _, err := os.Stat(path); err == nil {
			status["sherpa-onnx"] = "ok"
		}
	}
	if path := s.Config.FFmpeg; path != "" {
		if _, err := os.Stat(path); err == nil {
			status["ffmpeg"] = "ok"
		}
	}
	if path := s.Config.ModelPath; path != "" {
		if _, err := os.Stat(path); err == nil {
			status["model"] = "ok"
		}
	}
	if path := s.Config.TokensPath; path != "" {
		if _, err := os.Stat(path); err == nil {
			status["tokens"] = "ok"
		}
	}

	return c.JSON(http.StatusOK, status)
}

// transcribeAudio converts audio to WAV and runs sherpa-onnx-offline for transcription.
func (s *ASRService) transcribeAudio(ctx context.Context, audioBlob []byte, mimeType string) (string, string, error) {
	// Create a temporary working directory.
	tmpDir, err := os.MkdirTemp("", "flashmemo-asr-*")
	if err != nil {
		return "", "", errors.Wrap(err, "failed to create temp dir")
	}
	defer os.RemoveAll(tmpDir)

	// Determine input extension from MIME type.
	inputExt := extensionFromMIME(mimeType)
	inputPath := filepath.Join(tmpDir, "input"+inputExt)
	wavPath := filepath.Join(tmpDir, "audio.wav")

	// Write audio blob to temp file.
	if err := os.WriteFile(inputPath, audioBlob, 0644); err != nil {
		return "", "", errors.Wrap(err, "failed to write audio temp file")
	}

	// Convert to 16kHz mono WAV using ffmpeg.
	if err := s.convertToWAV(ctx, inputPath, wavPath); err != nil {
		return "", "", errors.Wrap(err, "failed to convert audio to WAV")
	}

	// Run sherpa-onnx-offline for transcription.
	content, lang, err := s.runSherpaOnnx(ctx, wavPath)
	if err != nil {
		return "", "", errors.Wrap(err, "sherpa-onnx transcription failed")
	}

	return content, lang, nil
}

// convertToWAV converts an audio file to 16kHz mono WAV format.
func (s *ASRService) convertToWAV(ctx context.Context, inputPath, outputPath string) error {
	args := []string{
		"-y", // overwrite output
		"-i", inputPath,
		"-ar", "16000", // 16kHz sample rate
		"-ac", "1", // mono
		"-sample_fmt", "s16", // 16-bit signed PCM
		outputPath,
	}

	cmd := exec.CommandContext(ctx, s.Config.FFmpeg, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		return errors.Wrap(err, fmt.Sprintf("ffmpeg failed: %s", stderr.String()))
	}

	if _, err := os.Stat(outputPath); err != nil {
		return errors.Wrap(err, "WAV output not created")
	}

	return nil
}

// runSherpaOnnx sends WAV to the ASR worker (runs on host with glibc) and returns transcribed text.
func (s *ASRService) runSherpaOnnx(ctx context.Context, wavPath string) (string, string, error) {
	// Read the WAV file.
	wavData, err := os.ReadFile(wavPath)
	if err != nil {
		return "", "", errors.Wrap(err, "failed to read WAV file")
	}

	// POST to ASR worker on Docker host.
	req, err := http.NewRequestWithContext(ctx, "POST", s.Config.WorkerURL, bytes.NewReader(wavData))
	if err != nil {
		return "", "", errors.Wrap(err, "failed to create ASR request")
	}

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", "", errors.Wrap(err, "ASR worker unreachable — is asr_worker.py running?")
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", "", errors.Wrap(err, "failed to read ASR response")
	}

	if resp.StatusCode != 200 {
		return "", "", errors.Errorf("ASR worker returned %d: %s", resp.StatusCode, string(body))
	}

	var result struct {
		Text string `json:"text"`
		Lang string `json:"lang,omitempty"`
		Error string `json:"error,omitempty"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		return "", "", errors.Wrap(err, "failed to parse ASR response")
	}
	if result.Error != "" {
		return "", "", errors.Errorf("ASR error: %s", result.Error)
	}

	if result.Lang == "" {
		result.Lang = "zh"
	}
	return result.Text, result.Lang, nil
}

// getCurrentUser retrieves the authenticated user from the request.
func (s *ASRService) getCurrentUser(ctx context.Context, c *echo.Context) (*store.User, error) {
	authHeader := c.Request().Header.Get(echo.HeaderAuthorization)
	cookieHeader := c.Request().Header.Get("Cookie")
	return s.authenticator.AuthenticateToUser(ctx, authHeader, cookieHeader)
}

// extensionFromMIME returns a file extension for a MIME type.
func extensionFromMIME(mimeType string) string {
	switch {
	case strings.Contains(mimeType, "webm"):
		return ".webm"
	case strings.Contains(mimeType, "ogg") || strings.Contains(mimeType, "opus"):
		return ".ogg"
	case strings.Contains(mimeType, "wav"):
		return ".wav"
	case strings.Contains(mimeType, "mp3") || strings.Contains(mimeType, "mpeg"):
		return ".mp3"
	case strings.Contains(mimeType, "mp4") || strings.Contains(mimeType, "m4a"):
		return ".m4a"
	case strings.Contains(mimeType, "aac"):
		return ".aac"
	default:
		return ".webm" // default for browser recordings
	}
}
