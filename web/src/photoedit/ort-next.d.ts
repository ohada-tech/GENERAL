// ort-next = onnxruntime-web 1.31 בכינוי (ראו ai-local.worker.ts). הטיפוסים של החבילה מכריזים רק על 'onnxruntime-web'.
declare module 'ort-next/webgpu' {
  export * from 'onnxruntime-web';
}
declare module 'ort-next/ort-wasm-simd-threaded.asyncify.wasm?url' {
  const url: string;
  export default url;
}
