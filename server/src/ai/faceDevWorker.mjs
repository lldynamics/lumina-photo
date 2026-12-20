// TypeScript entry point for local development. Builds use faceInference.js directly.
import { tsImport } from 'tsx/esm/api';
await tsImport('./faceInference.ts', import.meta.url);
