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

const AUDIO_MIME = "audio/webm;codecs=opus";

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

  const cleanup = useCallback(() => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    mediaRecorderRef.current = null;
    chunksRef.current = [];
  }, []);

  const startRecording = useCallback(async () => {
    if (!user || isRecording) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = MediaRecorder.isTypeSupported(AUDIO_MIME) ? AUDIO_MIME : "audio/webm";
      const recorder = new MediaRecorder(stream, { mimeType });
      mediaRecorderRef.current = recorder;
      chunksRef.current = [];

      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };

      recorder.onstop = async () => {
        const blob = new Blob(chunksRef.current, { type: mimeType });
        cleanup();
        setIsRecording(false);
        setElapsed(0);

        if (blob.size < 100) {
          toast.error("录音太短，请长按说话");
          return;
        }

        await saveVoiceMemo(blob, mimeType);
      };

      recorder.start();
      setIsRecording(true);

      // 计时器
      const started = Date.now();
      timerRef.current = window.setInterval(() => {
        setElapsed(Math.floor((Date.now() - started) / 1000));
      }, 200);
    } catch (err: any) {
      cleanup();
      setIsRecording(false);
      if (err.name === "NotAllowedError") {
        toast.error("麦克风权限被拒绝，请在浏览器设置中允许");
      } else {
        toast.error("录音启动失败");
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

  const saveVoiceMemo = async (blob: Blob, mimeType: string) => {
    if (!user) return;
    try {
      // 上传音频附件
      const buffer = new Uint8Array(await blob.arrayBuffer());
      const attachment = await attachmentServiceClient.createAttachment({
        attachment: create(AttachmentSchema, {
          filename: `闪念_${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.webm`,
          size: BigInt(blob.size),
          type: mimeType,
          content: buffer,
        }),
      });

      // 创建胶囊（语音无文字时显示图标）
      const voiceContent = "";
      await memoServiceClient.createMemo({
        memo: create(MemoSchema, {
          content: voiceContent,
          visibility: Visibility.PROTECTED,
          attachments: [create(AttachmentSchema, { name: attachment.name })],
        }),
      });

      // 刷新列表
      queryClient.invalidateQueries({ queryKey: memoKeys.lists() });
      toast.success("✨ 灵感已捕获");
    } catch (err) {
      console.error("保存失败:", err);
      toast.error("保存失败，请重试");
    }
  };

  // 取消录音（上滑取消，模拟闪念胶囊的取消手势）
  const handlePointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    startY.current = e.clientY;
    startRecording();
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    e.preventDefault();
    const dy = e.clientY - startY.current;
    if (dy < -80) {
      // 上滑超过 80px → 取消录音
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
      {/* 录音指示器 */}
      {isRecording && (
        <div className="flex flex-col items-center gap-1 transition-opacity duration-200">
          <span className="text-xs text-red-500 font-mono tabular-nums bg-background/90 px-2 py-1 rounded-full border border-red-200 dark:border-red-800">
            {elapsed}s
          </span>
          <span className="text-xs text-muted-foreground">↑ 上滑取消</span>
        </div>
      )}

      {/* 录音按钮 */}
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
        <span className="text-[10px] text-muted-foreground/60">
          按住录音
        </span>
      )}
    </div>
  );
}
