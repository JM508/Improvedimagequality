# Image Upscaler · Android On-Device AI Super-Resolution [简体中文](README.md) | English

Android local AI image upscaler and super-resolution powered by Real-CUGAN and Real-ESRGAN. Offline inference, privacy-first, photos never leave your device — it even works in airplane mode.

The models are Real-CUGAN and Real-ESRGAN. CUGAN is friendlier to illustration and anime line art; ESRGAN leans toward photos and animation. Android prefers ncnn + Vulkan for GPU inference, and falls back to onnxruntime-web if the GPU is switched off or unavailable.

- Download: <https://github.com/JM508/Improvedimagequality/releases>
- Web app: <https://wow-d9s.pages.dev/tools/upscale/>

Requires Android 8.0 (API 26) or later, arm64-v8a.

## What it does

- 2× upscaling, one pass only. Neither model stacks a second run.
- Native GPU is much faster: on an 800×800 image, CUGAN takes about 5 s and ESRGAN about 6 s; the same image through WASM takes one to two minutes.
- Cancel mid-inference and go straight back to the picker.
- Progress and completion notifications. If the device runs out of memory easily, lower the tile size, concurrency, or memory threshold.
- Results go to the gallery, or to a directory you choose. Processed images stay in history for full-screen viewing, saving, and multi-select deletion.
- Light, dark, and system-following colors; UI in 11 languages, following the system language by default.
- In-app update checks. Downloads are verified before installing, and a bad package is rejected.

## Privacy

Images never leave the phone. Decoding, scaling, inference, and encoding all happen locally; the app only handles files, notifications, keeping the screen awake, updates, and logs.

Logs stay on the device, with tokens, secrets, and share codes replaced before anything is written. If automatic reporting is enabled (default on), only a redacted summary and device info are sent when something goes wrong, to help track down the issue. Turn it off any time under Settings — Version.

The code is open, so you can check it yourself. Project license: [许可证/LICENSE.md](许可证/LICENSE.md). Upstream models and third-party components: [许可证/THIRD-PARTY.md](许可证/THIRD-PARTY.md).
