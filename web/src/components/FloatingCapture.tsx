import { create } from "@bufbuild/protobuf";
import { useQueryClient } from "@tanstack/react-query";
import { MicIcon, MicOffIcon } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import toast from "react-hot-toast";
import { attachmentServiceClient, memoServiceClient } from "@/connect";
import useCurrentUser from "@/hooks/useCurrentUser";
import { memoKeys } from "@/hooks/useMemoQueries";
import { cn } from "@/lib/utils";
import { AttachmentSchema } from "@/types/proto/api/v1/attachment_service_pb";
import { MemoSchema, Visibility } from "@/types/proto/api/v1/memo_service_pb";
import { getAccessToken } from "@/auth-state";

const AUDIO_MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"] as const;

function getSupportedAudioMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  for (const candidate of AUDIO_MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function getFileExtension(mimeType: string): string {
  if (mimeType.includes("ogg")) return "ogg";
  if (mimeType.includes("mp4")) return "m4a";
  return "webm";
}

/**
 * 浮动快速捕捉按钮 —— 按住录音，松手保存
 * 灵感来自锤子科技「闪念胶囊」
 */
export default function FloatingCapture() {
  const user = useCurrentUser();
  const queryClient = useQueryClient();
  const [isRecording, setIsRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const startY = useRef(0);
  const mimeTypeRef = useRef("audio/webm");

  const cleanup = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    mediaRecorderRef.current = null;
    chunksRef.current = [];
  }, []);

  const startRecording = useCallback(async () => {
    if (!user || isRecording) return;

    // 浏览器能力检测
    if (typeof MediaRecorder === "undefined") {
      toast.error("当前浏览器不支持录音功能");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      toast.error("当前环境不支持麦克风访问");
      return;
    }

    try {
      console.log("[FlashMemo] 请求麦克风权限...");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      console.log("[FlashMemo] 麦克风已授权, tracks:", stream.getAudioTracks().length);

      const supportedMime = getSupportedAudioMimeType();
      mimeTypeRef.current = supportedMime ?? "audio/webm";
      console.log("[FlashMemo] 音频格式:", mimeTypeRef.current, "supported:", !!supportedMime);

      // 对齐 useAudioRecorder：找得到支持的格式才传 mimeType
      const recorder = new MediaRecorder(stream, supportedMime ? { mimeType: mimeTypeRef.current } : undefined);
      mediaRecorderRef.current = recorder;
      chunksRef.current = [];
      console.log("[FlashMemo] MediaRecorder 已创建, state:", recorder.state);

      recorder.addEventListener("dataavailable", (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      });

      recorder.addEventListener("stop", async () => {
        console.log("[FlashMemo] 录音停止, chunks:", chunksRef.current.length);
        const blob = new Blob(chunksRef.current, { type: mimeTypeRef.current });
        cleanup();
        setIsRecording(false);
        setElapsed(0);

        if (blob.size < 100) {
          toast.error("录音太短，请长按说话");
          return;
        }

        await saveVoiceMemo(blob);
      });

      recorder.start();
      console.log("[FlashMemo] 录音已开始");
      setIsRecording(true);

      const started = Date.now();
      timerRef.current = window.setInterval(() => {
        setElapsed(Math.floor((Date.now() - started) / 1000));
      }, 200);
    } catch (err: any) {
      console.error("[FlashMemo] 启动失败:", err.name, err.message, err);
      cleanup();
      setIsRecording(false);
      if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
        toast.error("麦克风权限被拒绝，请在浏览器设置中允许");
      } else if (err.name === "NotFoundError") {
        toast.error("未检测到麦克风设备");
      } else if (err.name === "NotReadableError") {
        toast.error("麦克风被其他应用占用");
      } else {
        toast.error(`录音启动失败 (${err.name || "未知错误"})`);
      }
    }
  }, [user, isRecording, cleanup]);

  const stopRecording = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state === "recording") {
      recorder.stop();
    } else {
      cleanup();
      setIsRecording(false);
      setElapsed(0);
    }
  }, [cleanup]);

  const saveVoiceMemo = async (blob: Blob) => {
    if (!user) return;
    const mimeType = mimeTypeRef.current;
    try {
      console.log("[FlashMemo] 上传录音, size:", blob.size, "type:", mimeType);
      const buffer = new Uint8Array(await blob.arrayBuffer());
      const attachment = await attachmentServiceClient.createAttachment({
        attachment: create(AttachmentSchema, {
          filename: `闪念_${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.${getFileExtension(mimeType)}`,
          size: BigInt(blob.size),
          type: mimeType,
          content: buffer,
        }),
      });
      console.log("[FlashMemo] 附件上传成功:", attachment.name);

      const createdMemo = await memoServiceClient.createMemo({
        memo: create(MemoSchema, {
          content: "",
          visibility: Visibility.PROTECTED,
          attachments: [create(AttachmentSchema, { name: attachment.name })],
        }),
      });

      queryClient.invalidateQueries({ queryKey: memoKeys.lists() });
      toast.success("✨ 灵感已捕获，正在语音转文字...");

      // 自动语音转文字 (ASR)
      try {
        const token = getAccessToken();
        const memoName = createdMemo.name; // e.g. "memos/abc123"
        if (token && memoName) {
          const response = await fetch(`${window.location.origin}/asr/transcribe`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ memo_name: memoName }),
          });
          if (response.ok) {
            const result = await response.json();
            if (result.content) {
              toast.success(`📝 ${result.content.slice(0, 30)}${result.content.length > 30 ? "..." : ""}`);
              queryClient.invalidateQueries({ queryKey: memoKeys.lists() });
            }
          } else {
            console.warn("[FlashMemo] ASR failed:", response.status, await response.text());
          }
        }
      } catch (asrErr: any) {
        console.warn("[FlashMemo] ASR error:", asrErr.message);
      }
    } catch (err: any) {
      console.error("[FlashMemo] 保存失败:", err.name, err.message, err);
      toast.error(`保存失败: ${err.message || "请重试"}`);
    }
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    startY.current = e.clientY;
    startRecording();
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    e.preventDefault();
    const dy = e.clientY - startY.current;
    if (dy < -80) {
      cleanup();
      setIsRecording(false);
      setElapsed(0);
      toast("已取消录音", { icon: "🚫" });
    } else {
      stopRecording();
    }
  };

  if (!user) return null;

  return (
    <div className="fixed bottom-6 right-6 z-50 flex flex-col items-center gap-2">
      {isRecording && (
        <div className="flex flex-col items-center gap-1 transition-opacity duration-200">
          <span className="text-xs text-red-500 font-mono tabular-nums bg-background/90 px-2 py-1 rounded-full border border-red-200 dark:border-red-800">
            {elapsed}s
          </span>
          <span className="text-xs text-muted-foreground">↑ 上滑取消</span>
        </div>
      )}

      <button
        type="button"
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerUp}
        onContextMenu={(e) => e.preventDefault()}
        className={cn(
          "w-16 h-16 rounded-full flex items-center justify-center shadow-lg transition-all duration-200 select-none touch-none",
          "border-2 backdrop-blur",
          isRecording
            ? "bg-red-500 border-red-400 scale-110 animate-pulse shadow-red-500/25"
            : "bg-primary border-primary-foreground/20 hover:scale-105 hover:shadow-xl active:scale-95",
        )}
        aria-label={isRecording ? "松手保存，上滑取消" : "按住录音"}
      >
        {isRecording ? (
          <MicOffIcon className="w-7 h-7 text-white" />
        ) : (
          <MicIcon className="w-7 h-7 text-primary-foreground" />
        )}
      </button>

      {!isRecording && (
        <span className="text-[10px] text-muted-foreground/60">按住录音</span>
      )}
    </div>
  );
}
