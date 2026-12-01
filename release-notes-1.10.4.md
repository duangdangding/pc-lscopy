## 修复

- 修复 macOS 上能够接收其他设备发来的内容，但正常启动应用后无法主动配对、同步剪贴板或互传文件，并报 `No route to host (os error 65)` 的问题。
- macOS 应用新增「本地网络」用途声明及 `com.apple.security.network.client` / `server` 权限。
- macOS 默认启用 ad-hoc 签名，确保未配置 Apple Developer 证书的构建也会正确嵌入网络权限；配置 Developer ID 后仍可使用正式签名与公证。

## 升级提醒

- Mac 用户请直接升级到 **v1.10.4**；v1.10.2、v1.10.3 是中间修复版本，可以跳过。
- 升级后请从访达或启动台正常启动；首次访问局域网时，允许 lscopy 查找并连接本地网络上的设备。
- 如果此前拒绝过授权，请在「系统设置 → 隐私与安全性 → 本地网络」中打开 lscopy，然后按 `⌘Q` 完全退出并重新启动。

## 其他

- README 新增 macOS 局域网连接异常的判断与处理方法。
- 更新签名配置文档，说明默认 ad-hoc 签名及 Developer ID 覆盖方式。
