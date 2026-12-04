# AUTO-MAS-Cordis-Storage

本仓维护 AUTO-MASC 的官方插件，源自 AUTO-MAS-Cordis 提交 `d77a0c8a`。插件各自使用原 npm 名称和 Cordis ID。

- `storage-mysql`
- `storage-postgres`
- `storage-mongodb`

## 开发与打包

使用 Node.js 24 或更高版本及 Yarn 4。在仓库根目录执行以下命令，生成各插件的 JavaScript、资源及 npm 归档。

```shell
corepack yarn install --immutable
corepack yarn typecheck
corepack yarn build
corepack yarn run pack
```

本仓保留与锁文件校验值一致的官方 SDK 缓存。安装其余依赖使用正常的 npm 注册表。

源码入口为 `plugins/<id>/src/index.ts`，发行入口为 `dist/index.js`。归档和 SHA-512 清单位于 `release/`。
