/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Optional MapTiler key. When set, the "Outdoor" basemap becomes available. */
  readonly VITE_MAPTILER_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
