module.exports = {
  // 锁定版本的 SQLite 已随 npm 分发 Node-API 二进制，可直接加载于 Electron。
  rebuildConfig: { ignoreModules: ['better-sqlite3'] },
  packagerConfig: {
    asar: { unpack: '**/*.node' },
    executableName: 'NovelWritingWorkbench',
    // 主进程外部化了 SQLite 原生模块，依赖目录交给 Packager 自带的生产依赖裁剪。
    ignore: (file) => Boolean(file) && !/^\/(?:\.vite|node_modules|package\.json)(?:\/|$)/u.test(file),
  },
  plugins: [
    {
      name: '@electron-forge/plugin-vite',
      config: {
        build: [
          { entry: 'src/main/index.ts', config: 'vite.main.config.mjs', target: 'main' },
          { entry: 'src/preload.ts', config: 'vite.preload.config.mjs', target: 'preload' },
        ],
        renderer: [{ name: 'main_window', config: 'vite.renderer.config.mjs' }],
      },
    },
  ],
}
