import type { WorkbenchApi } from '../shared/library'

declare global {
  interface Window {
    readonly workbench: WorkbenchApi
  }
}
