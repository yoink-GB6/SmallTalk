// Feedback（意见箱，src/feedback.js）连的那个 Supabase 项目的地址和公开的 anon key。
//
// 这个地址和 key 是公开的（Supabase 的 anon key 本来就设计成放在网页里，权限由表上的行级安全和函数自己管：
// 意见箱的表对匿名全关，只能调几个 security definer 函数，见 docs/feedback/setup.sql）。
// 注意：这里【不是】模型 API key——SmallTalk 的任何私人数据都不会发去这个地址（见 src/feedback.js 文件头）。
// 2026-12-22 以前它在 src/ideas-config.js 里（和 Ideas 共用同一个项目）；Ideas 删掉后挪到这个中性的名字，值没变。

export const SUPABASE_URL = 'https://hrgottdtlnihablruxtr.supabase.co';
export const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhyZ290dGR0bG5paGFibHJ1eHRyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzEzMTcxOTAsImV4cCI6MjA4Njg5MzE5MH0.6Ng0E96W8VLnATqWgc_o7xVKCrzlewn0J-ba2ChpcE4';
