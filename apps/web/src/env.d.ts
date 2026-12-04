/// <reference types="astro/client" />

interface ImportMetaEnv {
  readonly PUBLIC_WS_URL: string;
  readonly PUBLIC_GATEWAY_HTTP: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
