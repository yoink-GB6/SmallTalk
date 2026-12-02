# 哇~这是什么
约会app？

small talk练习器？

无需运行程序的酒馆！

猜猜它为什么出现？

因为我发现small talk和silly tavern缩写都是st！

# 使用
（temp）web：https://still-snowflake-14c7.xl18745709810.workers.dev/

exe：解压后双击/`node server.mjs`+`http://127.0.0.1:5178/` or `node server.mjs --open` or smalltalk-win-x64.zip -> node.exe


## TL;DR：
### 和sillytavern的区别
更弱小？
功能更少？
自由度超低？
不用跑程序！
不用开termux！

# 功能
## 框架页面
静态页面提供展示框架，部署在 Cloudflare Pages

- [x] 记忆压缩
- [x] 风格
- [ ] 接口：api、Subscription（exe only）、(local model)
- [x] 安装到主屏幕（web only）
- [x] 酒馆助手脚本（兼容酒馆美化/正则）
- [x] 手机聊天/朋友圈/拉群
- [x] 读书(txt)/音乐(支持lrc)/划线

## 本地数据
数据存在使用设备本地

- [x] 数据迁移（含api需加密）
  - [x] 与SillyTavern互通单项如角色卡、预设等
  - [x] 与SillyTavern互通全局zip
  - [x] exe 与 web 互通全局zip
- [x] 角色卡、预设、世界书改名、正则、聊天记录、人设、作者注释、聊天内搜索、便签
- [x] 与SillyTavern聊天数据互通
- [ ] OneDrive云盘自动备份



# 声明
参卡酒馆1.19.0（`../SillyTavern-release/`）
素材灵感东拼西凑，有问题告诉我就行
