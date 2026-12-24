/**
 * Default offline model catalog metadata (no automatic downloads; explicit pull() only).
 */

export interface ModelCatalogFile {
  name: string;
  urls: string[];
  mirrorUrls: string[];
  sizeHintBytes?: number;
  sha256: string | null;
}

export interface ModelCatalogEntry {
  modelKey: string;
  description: string;
  files: ModelCatalogFile[];
  license: string;
}

export const DEFAULT_MODEL_CATALOG: Record<string, ModelCatalogEntry> = {
  'asr-paraformer-zh-int8': {
    modelKey: 'asr-paraformer-zh-int8',
    description: 'Sherpa-ONNX Paraformer Chinese ASR int8 quantized model (offline speech recognition)',
    files: [
      {
        name: 'model.int8.onnx',
        urls: ['https://huggingface.co/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14/resolve/main/model.int8.onnx'],
        mirrorUrls: ['https://hf-mirror.com/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14/resolve/main/model.int8.onnx'],
        sizeHintBytes: 243_000_000,
        sha256: 'f36a0433bcf096bd6d6f11b80a3ac8bed110bdca632fe0d731df8d1a84475945',
      },
      {
        name: 'tokens.txt',
        urls: ['https://huggingface.co/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14/resolve/main/tokens.txt'],
        mirrorUrls: ['https://hf-mirror.com/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14/resolve/main/tokens.txt'],
        sizeHintBytes: 100_000,
        sha256: '59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6',
      },
    ],
    license: 'Apache-2.0',
  },
  'embedding-bge-m3-q8': {
    modelKey: 'embedding-bge-m3-q8',
    description: 'BGE-M3 quantized ONNX embedding model for local multilingual retrieval',
    files: [
      {
        name: 'config.json',
        urls: ['https://huggingface.co/Xenova/bge-m3/resolve/main/config.json'],
        mirrorUrls: ['https://hf-mirror.com/Xenova/bge-m3/resolve/main/config.json'],
        sizeHintBytes: 2_000,
        sha256: '734a79bf12d388c1467a4e3ab625f45de7f6906cffcfb93a1eca1787504bed95',
      },
      {
        name: 'tokenizer.json',
        urls: ['https://huggingface.co/Xenova/bge-m3/resolve/main/tokenizer.json'],
        mirrorUrls: ['https://hf-mirror.com/Xenova/bge-m3/resolve/main/tokenizer.json'],
        sizeHintBytes: 17_000_000,
        sha256: '6710678b12670bc442b99edc952c4d996ae309a7020c1fa0096dd245c2faf790',
      },
      {
        name: 'tokenizer_config.json',
        urls: ['https://huggingface.co/Xenova/bge-m3/resolve/main/tokenizer_config.json'],
        mirrorUrls: ['https://hf-mirror.com/Xenova/bge-m3/resolve/main/tokenizer_config.json'],
        sizeHintBytes: 5_000,
        sha256: '7e4c1cc848840aeccdd763458c18dd525eb0f795c992e00ebe9c28554e7db2d4',
      },
      {
        name: 'special_tokens_map.json',
        urls: ['https://huggingface.co/Xenova/bge-m3/resolve/main/special_tokens_map.json'],
        mirrorUrls: ['https://hf-mirror.com/Xenova/bge-m3/resolve/main/special_tokens_map.json'],
        sizeHintBytes: 2_000,
        sha256: '8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835',
      },
      {
        name: 'onnx/model_quantized.onnx',
        urls: ['https://huggingface.co/Xenova/bge-m3/resolve/main/onnx/model_quantized.onnx'],
        mirrorUrls: ['https://hf-mirror.com/Xenova/bge-m3/resolve/main/onnx/model_quantized.onnx'],
        sizeHintBytes: 569_694_530,
        sha256: '0826f8c1ab9edf1801db86c61919d4d108e8bfc0b809ec823ad366882ff0b77d',
      },
    ],
    license: 'MIT',
  },
};
