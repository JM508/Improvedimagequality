# 第三方组件与上游许可

本项目不包含以下组件的实现与权利，仅按原样集成或构建分发。各组件的使用、再分发与商业授权以对应上游项目的 LICENSE 及官方说明为准。

## 超分模型

| 组件 | 本仓库中的文件 | 上游项目 | 许可依据 |
|---|---|---|---|
| Real-CUGAN | `_appsrc/tools/upscale/models/RealCUGAN/realcugan_2x_nodenoise.onnx`、`android-app/native-models/up2x-no-denoise.bin` / `.param`、`android-app/app/src/main/assets/models/upscale/up2x-no-denoise.bin` / `.param` | [bilibili/Real-CUGAN](https://github.com/bilibili/Real-CUGAN) | 以上游仓库 LICENSE 为准 |
| Real-ESRGAN | `_appsrc/tools/upscale/models/RealESRGAN/animevideov3_x2_256.onnx`、`android-app/native-models/x2.bin` / `.param`、`android-app/app/src/main/assets/models/upscale/x2.bin` / `.param` | [xinntao/Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) | 以上游仓库 LICENSE 为准 |

## 推理运行时与原生库

| 组件 | 本仓库中的文件 | 上游项目 | 许可依据 |
|---|---|---|---|
| ONNX Runtime Web | `_appsrc/tools/upscale/js/ort-wasm-simd-threaded.mjs` / `.wasm` 及两处副本 | [microsoft/onnxruntime](https://github.com/microsoft/onnxruntime) | 以上游仓库 LICENSE 为准 |
| upscalejs v2.1.0（含两处本地补丁，见文件头注释） | `_appsrc/tools/upscale/upscalejs.es.js` 及两处副本 | 上游 upscalejs 发行产物 | 以原项目声明为准 |
| ncnn 及推理二进制 | `android-app/app/src/main/jniLibs/arm64-v8a/libncnn.so`、`libncnn_anime.so`、`librealcugan_ncnn.so`、`librealsr_ncnn.so`、`libomp.so` | [Tencent/ncnn](https://github.com/Tencent/ncnn) 及对应模型转换工程 | 以上游各仓库 LICENSE 为准 |

## 说明

- 若将 APK 或衍生版本对外分发，除遵守本项目的 [LICENSE.md](../LICENSE.md) 外，还须一并保留上述上游项目的许可与署名要求。
- 上游许可更新或模型替换时，请同步修订本文件。
