import type { TokenDockApi } from '@shared/contracts';

declare global {
  interface Window {
    tokendock: TokenDockApi;
  }
}
