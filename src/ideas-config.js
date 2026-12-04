// Ideas 应用（手机里的「番外指令奇思妙想广场」）连的那张公开表。
//
// 这个地址和 key 是公开的（Supabase 的 anon key 本来就设计成放在网页里，权限由表上的行级策略管：
// 匿名只能读 / 新建 / 删 / 改 content、author、tags 三列；点赞只能走函数 ideas_like）。
// 和用户另一个站 Moon 的「指令集」页是同一个项目、同一张表的同一套数据。
// 注意：这里【不是】模型 API key——SmallTalk 的任何私人数据都不会发去这个地址（见 src/ideas-api.js 文件头）。

export const IDEAS_URL = 'https://hrgottdtlnihablruxtr.supabase.co';
export const IDEAS_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhyZ290dGR0bG5paGFibHJ1eHRyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzEzMTcxOTAsImV4cCI6MjA4Njg5MzE5MH0.6Ng0E96W8VLnATqWgc_o7xVKCrzlewn0J-ba2ChpcE4';
export const IDEAS_TABLE = 'ideas_items';
export const IDEAS_LIKE_FN = 'ideas_like';
