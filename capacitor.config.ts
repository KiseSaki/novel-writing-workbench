import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'cn.workbench.novelwriting',
  appName: '网文创作工作台',
  webDir: 'out/android-web',
  loggingBehavior: 'none',
  android: { minWebViewVersion: 110 },
}

export default config
