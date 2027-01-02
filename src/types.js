// 共享契约：所有模块之间只通过这里定义的数据结构和函数签名耦合。
// 这个文件没有运行时代码，只有 JSDoc 类型。改这里之前先想清楚会影响哪些模块。
//
// 原则：凡是酒馆自己有的格式（预设、世界书条目、正则脚本），一律保留酒馆的原始字段名，
// 这样对照酒馆源码和真实文件时不用做脑内翻译。只有角色卡做了一层归一化（Card）。

export {};

// ───────────────────────────── 基础 ─────────────────────────────

/** @typedef {'system'|'user'|'assistant'} Role */

/**
 * 聊天记录里的一楼。chat 数组一律「旧 → 新」排列。
 * @typedef {Object} ChatMessage
 * @property {'user'|'assistant'|'system'} role  system = 旁白
 * @property {string} name     说话人名字
 * @property {string} content  存储的原文（未经显示正则 / 发送正则处理）
 * @property {string} [memory]       外置记忆：这一轮（之前的用户输入 + 这条回复）压缩成的一句话，只挂在 assistant 楼上
 * @property {string} [memoryError]  上次压缩失败的原因
 * @property {{text: string, count: number, wait?: number}} [memoryMerged]
 *   外置记忆的「再压缩」：把较早的 count 条回复（从这条往前数的回复，含这条；隐藏的也算）的摘要合并成的一段，挂在段的最后一条回复上。
 *   wait 只在「已算好、还没换上」时有（成员各自的 memory 还在、照常按行发；切点再往后挪一次才换上）。规则见 src/memory-fold.js 文件头「合并段」。
 *   不用这个功能（memory.mergeEvery 不写）时永远不出现
 * @property {true} [memoryIn]   这条回复已被后面的合并段覆盖（自己的 memory 已删）：不再逐轮压缩。段作废时一起删掉，这一轮回到待压缩。
 *   读档时（memory-fold.js normalizeMerged）数不齐成员的段、孤儿标记都清掉
 * @property {true} [memoryStale]  「原文改过」（2026-11-29）：这一轮压好之后（有自己的 memory，含「-」；或已被合并段覆盖）原文又被手动编辑 /
 *   被卡的脚本、前端卡改过，摘要没有跟着更新。挂在这一轮的回复上（和 memory 同一条）；改的是用户输入也挂在这一轮的回复上。
 *   只是给「记忆」页看的提示：不发给模型、不影响折叠、不算待压缩、不触发请求；脚本和前端卡读不到；chatSig 判重不看它；跟着 .jsonl 的 extra.smalltalk 往返。
 *   合并段的成员带它时，「记忆」页整段显示。清掉的时机（重压、手改摘要、换候选 / 重新生成、删楼、段被拆或段文字被改）和规则见
 *   src/memory-fold.js 文件头「原文改过」。默认不写：只有打了标记才有这个键。读档时挂在没压好的楼上的（孤儿）删掉
 * @property {true} [memoryRaw]  「这一轮发原文」（2026-12-08）：用户在「记忆」页点这一轮的状态标识手动定的，挂在这一轮的回复上。
 *   标了 = 这一轮在切点之前时【即使有摘要也发原文】（记忆块在它的位置断开，原文按时间顺序进聊天记录）；摘要不删，取消标记立刻回到用摘要、不重压。
 *   标了的轮算「已处理」（不挡折叠）、不是待压缩（不自动压缩）、不会被选进合并组；已合并进一段的轮不能单独标。
 *   隐藏的楼照样不发、上下文上限照常从最老的丢（不因标记绕过）。编辑 / 换候选 / 重新生成不清它（摘要作废、标记留着），回复删了它跟着没。
 *   跟着 .jsonl 的 extra.smalltalk、整体备份往返；参与 chatSig 判重（和 memory 一样是存档内容）；脚本和前端卡读不到。
 *   默认不写：只在标了时有这个键。读档时值不是 true、挂在非回复楼或已换上的合并段成员上的删掉。规则见 src/memory-fold.js 文件头「这一轮发原文」
 * @property {MemoryTableOp[]} [memoryTable]  「记忆表格」（2026-12-11，memory.table 开着时）：这一轮压缩时压缩模型顺便交回的表格改动，和 memory 同一次写、
 *   挂在同一条回复上。没有改动 / 开关关着时不写这个键。换候选 / 重新生成 / 删楼让这一轮作废时跟摘要一起删（memory-fold.js dropMemory、chatfile.js selectSwipe / appendSwipe）；
 *   「原文改过」不动它；合并段（再压缩）不动它；开关关着时的压缩、不发请求的短回复不碰它。
 * @property {MemoryTableOp[]} [memoryTableEdit]  用户在「记忆」页手改表格的改动，追加在当时最后一条没隐藏的回复上，排在本楼 memoryTable 之后执行。
 *   换候选 / 重新生成不清（是用户自己的内容）；这一楼被删时跟着没。
 *   两者都跟着 .jsonl 的 extra.smalltalk、整体备份往返，参与 chatSig 判重（和 memory 一样是存档内容），分支时跟着消息深拷贝；脚本和前端卡读不到。
 *   当前表格不另存：从第 0 楼起把每楼的 memoryTable、memoryTableEdit 依次执行（src/memory-table.js tablesOf；隐藏着的楼跳过）。表 / 列的定义只在 memory-table.js TABLES。
 * @property {true} [hidden]  隐藏楼层（酒馆的「隐藏消息」，jsonl 里是 is_system: true）：留在记录里、照常显示（变淡）、能编辑能搜，
 *                              但【原文不发给模型】，也不参与楼层深度、世界书扫描、上下文上限。只在隐藏时写 true，平时不写这个字段。
 *                              外置记忆（2026-12-11 改的规矩）：隐藏的是回复时，挂在它上面的摘要、表格改动（memoryTable / memoryTableEdit）也不发；
 *                              合并段要成员回复全隐藏才不发。只在输出时过滤（memory-fold.js memoryWithheld / segmentWithheld）：隐藏 / 取消隐藏
 *                              不作废摘要、不拆合并段、不删表格改动、不触发压缩，取消隐藏就原样回来。
 *                              整轮（回复和它的输入）都隐藏、还没压过的轮隐藏期间不压。
 *                              和旁白（role 'system'）是两回事：旁白照常发送（作为 system 消息），旁白也可以被隐藏。
 *                              逐项规则和酒馆出处见 src/memory-fold.js 的「隐藏楼层」小节、src/ui/pipeline.js computePrompt。
 *                              老存档（这个功能以前导入的：st.is_system 为真、没有 hidden）：有写权限的标签页打开这个存档时
 *                              自动按隐藏处理并提示一句（chatfile.js legacyHiddenFloors，ui/archive.js adoptLegacyHidden）。
 */

/**
 * 记忆表格的一条改动（src/memory-table.js 文件头）。全按 id 存（表 id、列 id、行 id），改 TABLES 里的中文名不影响旧数据；
 * 行按【行 id】引用、不按行号：前面某一楼的改动被换掉（重压、补压、拆段后重压、删中间的楼、最后一楼换候选）时，后面的修改 / 删除仍落在原来那一行。
 * 指向已删掉的表 / 列、找不到的行 id、重复的 add 行 id（后来的忽略）、形状不对的改动执行时跳过。
 * @typedef {Object} MemoryTableOp
 * @property {string} t   表 id（TABLES[].id）
 * @property {'add'|'set'|'del'} op  add = 末尾加一行；set = 改那一行 v 里写了的格子（空串 = 清空）；del = 删那一行
 * @property {string} id  行 id（≤ 64 字）。add：新行的 id，生成改动的那一刻定好并存下（压缩结果在解析时、手改在点「加一行」时；默认 bytes.js randomToken），
 *   重放时不重新生成；set / del：要改 / 删的那一行。压缩模型看到和写的是行号，memory-table.js parseTableOps 按「这一楼之前的表格」换成行 id 再存
 * @property {Record<string, string>} [v]  {列 id: 文字}（add / set）；每格按列的 maxLen 截断（按码点）
 */

/**
 * 楼层深度：该楼之后还有几楼。最后一楼 depth = 0，倒数第二楼 = 1。
 * 正则的 minDepth/maxDepth、预设的 injection_depth、世界书的 depth 都用这个定义。
 */

/**
 * 变量仓库，会被宏（setvar 等）原地修改。
 * 值：宏写的是字符串 / 数字；酒馆助手的前端卡和脚本可以写任何能 JSON 化的值（嵌套对象、数组；2026-11-23 第 2 期起契约上放宽，
 * 以前其实也已经这样存了）。写进来之前一律过 vars-ops.js sanitize：任何一层的 __proto__ / constructor / prototype 键丢掉、超过 5 MB 不收。
 * @typedef {Object} Variables
 * @property {Record<string, any>} local   对应酒馆 chat_metadata.variables
 * @property {Record<string, any>} global  对应酒馆 extension_settings.variables.global
 */

// ───────────────────────────── 角色卡 card.js / png.js ─────────────────────────────

/**
 * 归一化后的角色卡（V1 / V2 / V3 都转成这个）。
 * @typedef {Object} Card
 * @property {string} name
 * @property {string} description
 * @property {string} personality
 * @property {string} scenario
 * @property {string} firstMes
 * @property {string[]} alternateGreetings
 * @property {string} mesExample
 * @property {string} systemPrompt             data.system_prompt（可覆盖预设的 main）
 * @property {string} postHistoryInstructions  data.post_history_instructions（可覆盖预设的 jailbreak）
 * @property {string} creatorNotes
 * @property {{prompt: string, depth: number, role: Role}|null} depthPrompt  data.extensions.depth_prompt，prompt 为空则为 null
 * @property {string} worldName                内嵌世界书的名字（没有则 ''）
 * @property {WorldEntry[]} worldEntries       内嵌 character_book 转换后的条目
 * @property {RegexScript[]} regexScripts      data.extensions.regex_scripts
 * @property {Object} raw                      原始卡 JSON，原样保留
 * @property {true} [worldDisabled]            卡自带的世界书（worldEntries）整本关掉：true = 不参与拼装（ui/pipeline.js allEntries）。
 *   【缺省 = 启用】：只有关掉时才写 true，打开就删掉这个键（读档 migrate.js normalizeCard 只认 true，别的值一律删掉）。
 *   这是 SmallTalk 自己的字段：不写进 raw、导出卡时不带（card-export.js exportCardJson 只读 raw / worldEntries / worldName / regexScripts）；
 *   整体备份里跟着卡记录走，但【不算卡的内容】——判重（backup.js cardSig）时去掉它：只差这个开关的两张卡是同一张卡，保留本机的开关。
 *   为什么需要它：酒馆运行时根本不用卡里内嵌的 character_book，只读卡用 data.extensions.world 指名绑定的世界书文件
 *   （public/scripts/world-info.js getCharacterLore）；内嵌的那份只是保存角色时服务端写进卡里的拷贝（src/endpoints/characters.js
 *   ~L628–640），可能是旧的。酒馆 zip 导入时，卡绑定的书文件一起导进来了，就把卡自带的这份关掉（tavern-convert.js applyWorldRules）。
 *   单独导入一张卡：启用（不写）。同名卡「更新」时保留旧卡的这个开关（archive.js addCard）。
 * @property {ScriptTree[]} [scripts]          酒馆助手脚本（2026-11-23 第 1 期：「脚本」页看、开关、增删、改代码；第 2 期起【运行】：
 *   2026-12-17 起只在用户放行（「应用全局美化」）后、在一个和主页面同源的隐藏 iframe 里跑（直通模式，见 ScriptTrust、ui/script-host.js）。运行时数据（脚本变量、角色卡变量）不在这里，在 'cardvars:<cardId>'，见 CardVars）。
 *   【缺省 = 跟着 raw】：没有这个键时，脚本树现场从 raw 解析（src/scripts.js cardScripts / parseCardScripts：
 *   data.extensions.tavern_helper.scripts，对象或 [[k,v]] 数组；没有它才看旧键 TavernHelper_scripts）。parseCard 不写这个键，
 *   所以已导入的卡不用迁移，不用这个功能的卡存储形状不变。用户在「脚本」页第一次改动时才把整棵规范化的树写进来，之后一直有（删光了是 []）。
 *   规范化的形状 = 酒馆助手新格式（字段名原样，见下面 Script / ScriptFolder），我们不认识的字段原样保留。
 *   读档（migrate.js normalizeCard）：不是数组 → 删掉这个键（回到跟着 raw）；是数组 → 规范化（坏条目丢掉、字段校正、id 补齐）。
 *   导出（card-export.js exportCardJson → scripts.js writeScriptsInto）：和 parseCardScripts(raw) 相同 → raw 一字不动；
 *   不同 → 只改动过的条目 / 字段，规则见 scripts.js 文件头。
 *   整体备份：跟着卡记录走，【算卡的内容】（含 enabled 开关，和卡自带正则的 disabled 一样；backup.js cardSig 用 cardScripts 的值比）。
 *   同名卡「更新」：以新卡文件为准（parseCard 的结果没有这个键，旧的改动丢掉——和正则一样）。
 *   不发给模型（拼装不读它），消息里的前端卡也读不到（frame-host.js 没有接口）。脚本自己能读到自己的名字 / 说明 / 按钮（getScriptName 等）。
 */

/**
 * 酒馆助手的一个脚本（新格式，酒馆助手 4.12.2 src/type/scripts.ts；括号里是缺省值）。规范化后每个字段都有。
 * @typedef {Object} Script
 * @property {'script'} type
 * @property {boolean} enabled        卡作者 / 用户设的开关（false）
 * @property {string} name            ('')
 * @property {string} id              酒馆助手里是 uuid；缺失 / 重复时我们补一个确定的 'st-<位置>'
 * @property {string} content         代码（''）。整段被 ``` 围起来时运行前剥掉外层（scripts.js stripCodeFence，第 2 期用）
 * @property {string} info            作者写的说明（''）
 * @property {{enabled: boolean, buttons: {name: string, visible: boolean}[]}} button   脚本按钮（enabled 缺省 true；第 4 期用）
 * @property {Object} data            脚本变量的【初值】（{}）。运行时 getVariables({type:'script'}) 读：CardVars.scripts[id] 有就用它，没有才用这里的 data；
 *                                    写一律写进 CardVars.scripts[id]，不改这里（卡文件只读，没改过的卡导出逐字不变）。导出卡时不把运行时的值写回 data（2026-11-23 定的，见 CardVars）
 * @property {{data: boolean, button: boolean}} export_with   导出时带不带 data / 按钮（都缺省 true）。只在单个脚本导出时生效，导出卡时这一期不处理
 *
 * 文件夹（只有一层，里面只能是脚本）。
 * @typedef {Object} ScriptFolder
 * @property {'folder'} type
 * @property {boolean} enabled        关着的文件夹里的脚本都不运行
 * @property {string} name
 * @property {string} id
 * @property {string} icon            ('fa-solid fa-folder')
 * @property {string} [color]         原来没有就不写（酒馆助手缺省用主题的引用色）
 * @property {Script[]} scripts
 *
 * @typedef {Script|ScriptFolder} ScriptTree
 */

/**
 * 一张卡的运行时数据（酒馆助手第 2 期）：存储键 'cardvars:<cardId>'（纯逻辑 src/cardvars.js；读写 ui/state.js persist.cardVars、ui/frame-host.js 的变量作用域）。
 * 三个字段都【默认不写】，三个都没有时整条记录不存在（写空了就删键）——不用脚本的卡存储里没有这个键。
 * @typedef {Object} CardVars
 * @property {Object} [character]   角色卡变量（getVariables({type:'character'})）。没有 = 用卡文件里带的初值（data.extensions.tavern_helper.variables，
 *                                  旧卡是 TavernHelper_characterScriptVariables；scripts.js cardCharacterVars）。写过就以这里为准，哪怕是空表 {}
 * @property {Record<string, Object>} [scripts]   脚本变量，按脚本 id（getVariables({type:'script'})）。没有某个 id = 用卡里那个脚本的 data（初值）。
 *                                  脚本在「脚本」页被删掉后它的这一项留着不管（不影响任何东西，删卡时整条删）
 * @property {Record<string, string>} [storage]   以前脚本沙箱里 localStorage 替身存的「小设置」（2026-12-17 沙箱删了，现在没人写也没人读；脚本用的是真 localStorage。字段和已有数据原样留着、照常进备份）；值只能是字符串，总长上限 20 MB（cardvars.js STORAGE_LIMIT；2026-11-23 从 5 MB 放宽）
 *
 * 为什么不放进卡记录：卡记录里有头像（可能几 MB），脚本可能每条消息都写变量；也不该让「玩着玩着」改变卡的内容签名（backup.js cardSig 不看它）。
 * 读入容错（normalizeCardVars）：不是对象 = 没有；某个字段形状不对 = 那个字段没有；变量值过 vars-ops.js sanitize；storage 的非字符串值丢掉、超长从后面截掉。
 * 读的时机：换卡时异步读（state.js loadCardVars），读回来之前不写它、要读写它的先 await cardVarsReady()。
 * 整体备份：跟着卡走（备份文件里卡那一项的 vars 字段，backup.js buildBackup）。恢复时新建的卡整条带过来（卡 id 换算）；
 *   并进本机已有的卡（cardSig 判成同一张）：按键取并集、本机已有的键保留本机的值（character 按变量名，scripts 先按脚本 id 再按变量名，storage 按键；
 *   和全局变量的规矩一致，cardvars.js unionCardVars），在恢复的写入事务里做。空浏览器 = 按备份。
 * 删卡：和卡在同一个事务里删（archive.js deleteCard）。同名卡「更新」：卡 id 不变，cardvars 保留（脚本数据、小设置不丢）。
 * 导出卡（PNG / JSON、导出成酒馆目录）：【不写回】卡文件（2026-11-23 定的）。理由：卡文件只读，没改过的卡导出逐字不变是硬要求；
 *   运行时数据是「玩出来的状态」，像聊天记录一样不该跟着分享出去的卡走；要带走用整体备份。代价：导出给酒馆后，酒馆里的脚本从卡里的初值重新开始。
 *   export_with（单个脚本的导出开关）照旧只在「脚本」页导出单个脚本时生效。
 * 不发给模型（拼装、宏都不读它）；只有这张卡的前端卡（character）和脚本（character、自己的 script）读写得到。
 */

/**
 * 「允许直接操作页面」（脚本的直通模式，2026-11-24 起）：这台设备上对某张卡的信任记录。纯逻辑 src/script-trust.js，运行时 ui/script-host.js。
 * 存在 localStorage['smalltalk.scriptTrusted']（data-inventory.js LOCAL_STORAGE_PREFS），【不在】IndexedDB：不进整体备份、不随卡导出、恢复时不动。
 * @typedef {Object} ScriptTrust
 * @property {string} id      卡 id
 * @property {string[]} fp    打开开关那一刻启用脚本的代码指纹（每个 content 的 SHA-256 十六进制，去重排序；script-trust.js scriptFingerprint）
 *
 * 【2026-12-17 起脚本只有两档（用户定的）】不跑（默认，没有有效记录）/ 放行后在主页面里跑（直通模式）。不再有「默认在沙箱里跑」：
 *   盖在聊天区上的沙箱悬浮 iframe 不再创建（script-host.js wanted() 没放行返回 'untrusted'，什么都不建；scriptsRunState() / scriptStatus 给「脚本」区显示「未运行」）。
 *   沙箱那套（悬浮区裁剪、postMessage 通道、沙箱 localStorage / 对话框 / window.open 替身、parent 遮蔽、「隐藏悬浮界面」开关）2026-12-17 已删。
 *   直通模式下桩把 TavernHelper、SillyTavern、Mvu、eventOn、waitGlobalInitialized、$、_ 等全局也挂到主页面 window 上（同酒馆主页面；卡里 window.parent.X 的写法要用），
 *   只挂主页面上原来没有的名字、只挂数据属性；名字记在桥的 exposed 上，拆的时候宿主在 page-guard 撤销 / 查残留之前摘掉（不算卡留下的东西）。
 *   不受影响：消息里的前端卡（render.js 每楼一个 sandbox iframe）、宿主自己算的 MVU 第一遍、提示词模板、正则；requestMvu / 世界书事件在没跑脚本时立刻给 null，不空等。
 * 生效条件：有这条记录，且现在每个启用脚本的哈希都在 fp 里（trustCovers）。不满足时（2026-12-17 起，用户定：开和关只能是用户手动）：
 *   - 内存里还是放行确认过的那个卡对象（script-host.js trustSeen；「脚本」区的启用 / 停用、编辑、新建、删除、排序、导入脚本文件、批量、改按钮都是原地改它）
 *     或者是说明书卡（isGuideCard，升版换了对象）→ 按现在启用的脚本重记 fp，照旧放行；
 *   - 否则（卡内容被从外面整个换掉：导入同名卡「更新那张卡」、恢复备份 / 镜像、酒馆 zip 覆盖——这些都换成新的卡对象）→ 删掉记录、提示一次
 *     「这张卡被导入 / 恢复换成了不同的脚本，已关闭…」，这张卡的脚本停止运行。只有这一种自动关。
 * 用户自己在「脚本」区保存代码时，如果保存前信任有效，保存后按新代码重记（tab-scripts.js saveDraft）——是用户自己写的，不算「没看过的新代码」。
 * 删卡时删记录（archive.js deleteCard → forgetTrust）。
 * 打开只有两条路，都要用户在确认框（trust-confirm.js askTrust）里点「打开」：「脚本」区的勾选框（界面叫「应用全局美化」），
 * 和 2026-12-10 起的「导入单张卡后主动问」（importer.js importFiles → tab-scripts.js offerTrustAfterImport；2026-12-17 起有启用的脚本就问，
 * 框里多一句「这张卡带脚本，不应用就不会运行」（trust-why）；以前只在 script-trust.js scriptsWantPage 猜它要改页面时问；不用 = 什么都不记）。两条路共用 tab-scripts.js askAndTrust，确认后再核对当前卡和 scriptsBlocked()。
 * 例外（2026-12-12）：「保险箱模式」（trust-confirm.js inSealedVaultMode：vaultInfo.mode === 'vault' 且本机没有明文 key 并存，解锁或跳过都算）下
 * key 主页面读不到，勾选框直接应用、不弹框（只认用户真的点：click 事件 isTrusted；页面代码点出来的照常弹框，2026-12-17）；导入后主动问的框保留但没有「能读到 API key」那句（trust-warn）。其余情况原样。
 *
 * script-host.js 给界面的接口：
 *   trustedNow(cardId = 当前卡) → boolean   有记录且覆盖当前启用的脚本（只读，不删记录）
 *   setTrusted(on)                          对当前卡打开 / 关掉（打开 = 按现在启用的脚本记指纹），然后 restartScripts()
 *   forgetTrust(cardId)                     删记录（不重建：删卡时卡已经不在了）
 *   scriptSandboxInfo().trusted              现在跑着的是不是直通模式
 *   scriptSandboxInfo().lastRestore / lastCheck / watching / reloadPending   最近一次拆直通的撤销计数 {nodes, classes, attrs, props, moved, sheets, hard[]}、
 *                                           残留检查（含 hard，空 = 干净）、直通运行期间的观察器开着没有、是不是正等着自动刷新（测试 / 调试用）
 *
 * 直通模式的运行方式：同源、无 sandbox 的隐藏 iframe（挂在 <body> 下，1×1 透明），桩（script-stub.js）和沙箱同一份、协议同一套，
 * 只换传输：宿主挂在 iframe 元素上的桥 frameElement.__smalltalkBridge = {receive(msg), pull(), toStub}，不走 postMessage。
 * 脚本的 $ / jQuery 是在 iframe 里另装的一份、绑着主页面 window / document 的 jQuery（照酒馆助手：$ 指向酒馆页面）。
 * 拆的时候（2026-12-12 起「拆干净」，规则全在 ui/page-guard.js 文件头）：移除 iframe（浏览器同步发 pagehide；之后它的回调——连挂在主页面上的定时器、
 * 监听、观察器——都不再被调用）→ 停掉颜色联动 → restorePage 按建之前拍的快照撤销（关键节点放回原位、新加的节点 / 样式表 / iframe 删掉、
 * html / body / 关键节点的 class / 属性 / 行内样式恢复、<head> 原有节点恢复、adoptedStyleSheets、on* 属性）→ 主题 / 顶栏跟色重新应用、楼层整体重画 →
 * checkPage 查残留。撤不掉的（插过 <script>、全局函数 / 原型被换、html/head/body 被换、关键节点被挂 shadow root、网址路径被改、<link> 样式表规则被改）
 * 或查出残留（顶栏 / 聊天区 / 输入区看不见、来路不明的大块遮挡）→ 自动刷新一次，落在目标存档上：
 *   sessionStorage['smalltalk.trustedReload'] = {at, card, chat, draft, greeting, why[], landed?}（一次性；刷新后手机不停在锁屏、保险箱锁屏照旧；
 *   目标是草稿就再开一次那张卡的新对话；同一目标 60 秒内不再自动刷新）。刷新前 flushNow，写不下去就不刷。
 * 离开的路都经过 teardown：换卡 / 开另一张卡的新对话、关开关、指纹变了自动关、删卡、同名卡「更新」、恢复备份开始时。同一张卡换存档 / 进草稿不拆。
 *
 * 颜色联动（ui/theme-link.js，2026-11-27）：直通期间脚本改了 --SmartTheme* / --mainFontFamily / --mainFontSize，聊天一侧（#top-bar、#sheld）的我们的变量跟着变，
 * 内联写在这两个容器上，右侧面板不跟；拆的时候撤销。接口：startThemeLink() / stopThemeLink() / themeLinkInfo() → {active, styled, changed: 酒馆变量名[], applied}
 * （scriptSandboxInfo().themeLink）。只改界面外观，不碰任何存储。
 */

/**
 * png.js
 * @callback ReadCardFromPng
 * @param {Uint8Array} bytes  PNG 文件内容
 * @returns {Object}          卡的原始 JSON（优先 ccv3，其次 chara）；找不到则 throw
 *
 * card.js
 * @callback ParseCard
 * @param {Object} rawJson
 * @returns {Card}
 *
 * @callback ConvertCharacterBook      对应酒馆 world-info.js convertCharacterBook
 * @param {Object} characterBook       {name, entries:[...]}
 * @returns {WorldEntry[]}
 *
 * @callback ParseWorldbook            独立世界书文件 {entries: {"0": {...}}} → 数组，补齐默认值
 * @param {Object} rawJson
 * @param {string} bookName
 * @returns {WorldEntry[]}
 *
 * @callback DetectJsonKind            拖进来的 JSON 是什么
 * @param {Object} rawJson
 * @returns {'card'|'preset'|'worldbook'|'regex'|'unknown'}  regex = 单个脚本对象或脚本数组
 *
 * ── 导出（反方向）──
 * png.js
 * @callback WriteCardToPng            照酒馆 character-card-parser.js write：删掉旧的 chara / ccv3 tEXt 块（关键字不分大小写），
 *                                     在 IEND 前写 chara（cardJson 原样）和 ccv3（spec 改成 chara_card_v3 / 3.0）。不改输入。
 * @param {Uint8Array} pngBytes        必须是完整合法的 PNG（IHDR 开头、有 IEND、CRC 正确），否则 throw（中文说明）
 * @param {Object} cardJson            通常是 exportCardJson 的结果
 * @returns {Uint8Array}
 *
 * @callback DataUrlToBytes            'data:...;base64,...' → 字节（头像 state.avatar 就是这种）；不是 base64 data URL 则 throw
 * @param {string} dataUrl
 * @returns {Uint8Array}
 *
 * @callback IsPng                     字节是否以 PNG 文件头开始
 * @param {Uint8Array} bytes
 * @returns {boolean}
 *
 * card-export.js
 * @callback ExportCardJson            Card → 酒馆卡 JSON。以 card.raw 为底，只覆盖 card.worldEntries（→ data.character_book）
 *                                     和 card.regexScripts（→ data.extensions.regex_scripts，去掉 origin），
 *                                     以及和 raw 解析结果不同的文字字段（description / personality / scenario / mesExample →
 *                                     顶层 + data.*；systemPrompt / postHistoryInstructions → data.*；depthPrompt.prompt →
 *                                     data.extensions.depth_prompt.prompt，同酒馆 charaFormatData）；没改过的卡结果与 raw 相同。
 *                                     V1 卡只有在必须写世界书 / 正则 / 只有 data 里才有的字段时才升级成 V2。不修改 card.raw。
 *   卡的文字字段（description 等）存在 Card 上（从 raw 解析出来单存），「拼装」页就地编辑改的是它们，不改 raw。
 * @param {Card} card
 * @param {{stripPrivate?: boolean}} [options]  stripPrivate: 照酒馆导出时的 unsetPrivateFields（fav=false、删 chat），分享用
 * @returns {Object}
 *
 * @callback SerializeWorldbook        条目数组 → 酒馆独立世界书文件 {entries: {"<uid>": {...}}}；字段 = newWorldInfoEntryTemplate 默认值
 *                                     + 条目自身全部字段，去掉 book。文件里不写书名（酒馆用文件名当书名）。
 * @param {WorldEntry[]} entries
 * @returns {{entries: Object<string, Object>}}
 *
 * @callback SafeFileName              下载用的文件名：去掉 / ? < > \ : * | " 和控制字符、首尾空格和点，Windows 保留名前加 _，
 *                                     按 UTF-8 截到 200 字节，中文和 emoji 保留；空了用 fallback
 * @param {string} name
 * @param {string} [ext]               'png' 或 '.png' 都行
 * @param {string} [fallback='未命名']
 * @returns {string}
 */

// ───────────────────────────── 世界书 worldinfo.js ─────────────────────────────

/**
 * 世界书条目，字段名与酒馆 world-info 文件一致（见 world-info.js newWorldInfoEntryDefinition）。
 * 值为 null 的字段表示「用全局设置」。
 * @typedef {Object} WorldEntry
 * @property {number} uid
 * @property {string[]} key            主关键词；"/pattern/flags" 形式按正则处理
 * @property {string[]} keysecondary
 * @property {string} comment          条目标题
 * @property {string} content
 * @property {boolean} constant        常驻（蓝灯）
 * @property {boolean} selective
 * @property {0|1|2|3} selectiveLogic  0 AND_ANY, 1 NOT_ALL, 2 NOT_ANY, 3 AND_ALL
 * @property {number} order
 * @property {0|1|2|3|4|5|6|7} position  0 角色定义前, 1 角色定义后, 2 AN 上, 3 AN 下, 4 @深度, 5 示例前, 6 示例后, 7 outlet
 * @property {number} depth            position=4 时使用
 * @property {0|1|2|null} role         position=4 时使用：0 system, 1 user, 2 assistant；null 当作 0
 * @property {boolean} disable
 * @property {number} probability      0-100
 * @property {boolean} useProbability
 * @property {number|null} scanDepth
 * @property {boolean|null} caseSensitive
 * @property {boolean|null} matchWholeWords
 * @property {boolean} excludeRecursion      递归轮次里不能被激活
 * @property {boolean} preventRecursion      自己的内容不进递归缓冲
 * @property {boolean|number} delayUntilRecursion
 * @property {string} outletName       position=7 时使用
 * @property {string} book             来自哪本世界书（我们加的字段，用于界面显示）
 */

/**
 * @typedef {Object} WorldInfoSettings
 * 界面已隐藏 recursive / caseSensitive / matchWholeWords / includeNames，拼装时固定为酒馆默认（开 / 关 / 开 / 开），
 * 忽略存储里的旧值（2026-11-22 用户定，见 worldinfo.js effectiveWiSettings）；只有 scanDepth 还可调。
 * @property {number} [scanDepth=2]            扫描最近几楼
 * @property {boolean} [recursive=true]
 * @property {number} [maxRecursionSteps=0]    0 = 不限（内部仍需防死循环）
 * @property {boolean} [caseSensitive=false]
 * @property {boolean} [matchWholeWords=false]
 * @property {boolean} [includeNames=true]     扫描文本是否写成 "name: content"
 */

/**
 * @typedef {Object} WorldInfoActivation
 * @property {WorldEntry} entry
 * @property {'constant'|'key'} reason
 * @property {string} [matchedKey]         命中的主关键词
 * @property {string[]} [matchedSecondary] 参与判定的次要关键词
 * @property {number} pass                 第几轮扫描命中：0 = 首轮，>=1 = 递归
 */

/**
 * @typedef {Object} WorldInfoSkip
 * @property {WorldEntry} entry
 * @property {'disabled'|'no-key-match'|'secondary-failed'|'probability'} reason
 *   （以前还有 'unsupported-position'：作者注释上 / 下的条目。做了作者注释之后它们照常激活，不再出现在 skipped 里）
 */

/**
 * 一组 @深度 条目（同 depth 同 role 合并成一段）。
 * @typedef {Object} WorldInfoDepthGroup
 * @property {number} depth
 * @property {Role} role
 * @property {string} content       已按顺序用 \n 拼好
 * @property {WorldEntry[]} entries 组成它的条目，顺序与 content 一致
 */

/**
 * @typedef {Object} WorldInfoResult
 * @property {string} before                 position 0，已用 \n 拼好（未套 wi_format）
 * @property {string} after                  position 1
 * @property {WorldEntry[]} beforeEntries    组成 before 的条目，顺序与文本一致
 * @property {WorldEntry[]} afterEntries
 * @property {string[]} [beforeContents]     组成 before 的各条目宏替换之后的文字（与 beforeEntries 一一对应）；assemble.js 用它逐条对齐出处
 * @property {string[]} [afterContents]      同上，after
 * @property {WorldInfoDepthGroup[]} depth   position 4（每组另有 contents：各条目替换后的文字，与 entries 一一对应）
 * @property {string[]} examplesBefore       position 5，每个条目一项
 * @property {string[]} examplesAfter        position 6
 * @property {string[]} anTop                position 2「作者注释上」，每个条目一项，已是最终顺序（order 小的在上）
 * @property {WorldEntry[]} anTopEntries     与 anTop 一一对应
 * @property {string[]} anBottom             position 3「作者注释下」
 * @property {WorldEntry[]} anBottomEntries
 *   这两组只在这一轮插作者注释时才发（assemble.js「作者注释」、author-note.js 文件头）；不插的轮次照样算激活过
 * @property {Record<string, string>} outlets  position 7，outletName → 拼好的文本
 * @property {WorldInfoActivation[]} activated
 * @property {WorldInfoSkip[]} skipped
 */

/**
 * worldinfo.js
 * @callback ScanWorldInfo
 * @param {Object} args
 * @param {WorldEntry[]} args.entries
 * @param {ChatMessage[]} args.chat                 旧 → 新，包含用户刚发的那一楼
 * @param {WorldInfoSettings} [args.settings]
 * @param {(text: string) => string} [args.substitute]  宏替换，用于关键词和条目内容；默认原样返回
 * @param {() => number} [args.rng]                 默认 Math.random；测试里传固定值
 * @returns {WorldInfoResult}
 */

// ───────────────────────────── 宏 macros.js ─────────────────────────────

/**
 * @typedef {Object} MacroContext
 * @property {string} user
 * @property {string} char
 * @property {string} [description]
 * @property {string} [personality]
 * @property {string} [scenario]
 * @property {string} [persona]
 * @property {string} [mesExamples]
 * @property {string} [original]            {{original}}，只替换一次
 * @property {ChatMessage[]} [chat]         供 lastMessage 等使用
 * @property {Variables} [variables]        会被原地修改
 * @property {Record<string, string>} [outlets]  {{outlet::name}}
 * @property {Date} [now]
 * @property {() => number} [rng]
 * @property {string} [seed]                「按存档固定」的随机种子（pipeline.js macroContext 给的是 `卡id:存档id`）。
 *   {{pick}} 用它 + 原文哈希 + 偏移取值（对应酒馆的 chatIdHash）；没有（单元测试、还没存档）时只用原文哈希 + 偏移（旧行为）。
 * @property {string} [authorsNote]         {{authorsNote}} 的值：当前存档作者注释的正文原文（酒馆 authors-note.js ~L606）。没有 = ''
 * @property {boolean} [stableRandom]       true：{{random}} / {{roll}} 也改用 seed + 原文哈希 + 偏移的确定性取值（GlobalRecord.stableRandom，酒馆没有）；
 *   此时忽略 rng。false / 省略：照旧用 rng（每次都变，和酒馆一致）
 */

/**
 * macros.js
 * @callback Substitute
 * @param {string} text
 * @param {MacroContext} ctx
 * @returns {string}
 */

// ───────────────────────────── 正则 regex.js ─────────────────────────────

/**
 * 正则脚本，字段与酒馆导出的 JSON 一致。
 * @typedef {Object} RegexScript
 * @property {string} id
 * @property {string} scriptName
 * @property {string} findRegex        "/body/flags" 或裸字符串
 * @property {string} replaceString
 * @property {string[]} trimStrings
 * @property {number[]} placement      1 用户输入, 2 AI 输出, 3 斜杠命令, 5 世界书, 6 推理
 * @property {boolean} disabled
 * @property {boolean} markdownOnly    只影响显示
 * @property {boolean} promptOnly      只影响发给模型的内容
 * @property {boolean} runOnEdit
 * @property {0|1|2} substituteRegex   0 不替换宏, 1 原样替换, 2 替换并转义
 * @property {number|null} minDepth
 * @property {number|null} maxDepth
 * @property {'global'|'preset'|'card'} [origin]  我们加的字段：来源
 */

/**
 * @typedef {Object} RegexRunOptions
 * @property {number} placement              本次调用的位置（1 / 2 / ...）
 * @property {boolean} [isMarkdown=false]    为显示而调用
 * @property {boolean} [isPrompt=false]      为拼 prompt 而调用
 * @property {boolean} [isEdit=false]
 * @property {number} [depth]                楼层深度；不传则不做深度过滤
 * @property {(text: string) => string} [substitute]  宏替换；默认原样返回
 * @property {(info: {script: RegexScript, before: string, after: string}) => void} [onApply]  每条脚本实际改动文本时回调，供界面展示
 * @property {(info: {script: RegexScript, before: string, after: string, spans: {at: number, len: number, out: string}[]}) => void} [onSpans]
 *   同 onApply，另给这条脚本的每一处替换：before 里 [at, at+len) 换成了 out（按 at 从小到大）。只给划线的「选区对回原文」用（highlight.js displayMap），
 *   不传时 regex.js 不记、结果和以前逐字相同
 */

/**
 * regex.js
 * @callback RunRegexScripts
 * @param {string} text
 * @param {RegexScript[]} scripts   调用方已按「全局 → 预设 → 角色卡」排好序
 * @param {RegexRunOptions} options
 * @returns {string}
 *
 * @callback RegexFromString       对应酒馆 utils.js regexFromString
 * @param {string} input
 * @returns {RegExp|undefined}
 */

// ───────────────────────────── 拼装 assemble.js ─────────────────────────────

/**
 * 预设：就是酒馆 OpenAI 预设的原始 JSON，不做转换。
 * 关键字段：prompts[]、prompt_order[]、squash_system_messages、names_behavior、wi_format、
 * scenario_format、personality_format、new_chat_prompt、new_example_chat_prompt、send_if_empty、
 * assistant_prefill、extensions.regex_scripts。
 * @typedef {Object} Preset
 */

/**
 * 一条输出消息里某一段内容的出处。
 * @typedef {Object} Source
 * @property {'prompt'|'marker'|'chat'|'worldinfo'|'depthPrompt'|'example'|'utility'|'prefill'|'memory'|'authorNote'} kind
 *   prompt       预设里的普通条目（含被注入到聊天记录里的绝对位置条目）
 *   marker       预设里的占位条目被填上了内容（角色描述、persona 等）
 *   chat         聊天记录里的一楼
 *   worldinfo    世界书（before/after 标记，或 @深度 条目）
 *   depthPrompt  角色卡自带的深度提示
 *   example      示例对话
 *   utility      new_chat_prompt / new_example_chat_prompt / send_if_empty 这类工具提示
 *   prefill      assistant_prefill
 *   memory       外置记忆（app.js 在 assemble 之后插入的；assemble 本身不产生）
 *   authorNote   这个存档的作者注释正文（id 'authorNote'）。和它拼在一起的世界书「作者注释上 / 下」条目仍是 worldinfo
 * @property {string} id      预设条目的 identifier / 楼层号 / 世界书 uid 等
 * @property {string} label   给人看的名字
 * @property {number} chars   这一段的字符数
 * @property {number} [depth] 若是按深度注入的，注入深度
 * @property {'system_prompt'|'post_history_instructions'} [cardField]  kind 'prompt' 且这段是角色卡覆盖 main / jailbreak 的内容时：
 *   原文来自卡的哪个字段（「拼装」页就地编辑用，src/ui/prompt-edit.js）
 * @property {string} [book]  kind 'worldinfo' 且能逐条对齐时：条目所在的书名（WorldEntry.book；和 id = uid 一起认出是哪一条）
 */

/**
 * @typedef {Object} AssembledMessage
 * @property {Role} role
 * @property {string} content
 * @property {string} [name]
 * @property {Source[]} sources  合并（同深度同角色合并、squash）后一条消息可能有多个出处，顺序与 content 一致
 *
 * 「拼装」页的字数统计（src/prompt-stats.js）只读 sources：按 kind（marker 再按 id）归成
 * 预设 / 角色卡 / persona / 世界书 / 聊天 / 记忆 / 其它，各段之间的 '\n' 记为「连接符」。
 * 所以新增 Source.kind 或 marker id 时，要同步改 prompt-stats.js 的 categoryOf，否则会落进「其它」。
 */

/**
 * @typedef {Object} AssembleLogEntry
 * @property {'info'|'warn'} level
 * @property {string} message   例如「main 被角色卡 system_prompt 覆盖」「条目 xxx 未启用，跳过」
 */

/**
 * 有上下文上限时 assemble 多返回的预算结果。token 数都是估算。
 * @typedef {Object} AssembleBudget
 * @property {number} limit        openai_max_context（或自定义的上限）
 * @property {number} reply        给回复预留的 openai_max_tokens
 * @property {number} available    limit − reply
 * @property {number} used         实际占用 = Σ spent
 * @property {{primer: number, reserved: number, fixed: number, utility: number, chat: number, examples: number}} spent
 *   primer 回复开头固定的 3；reserved 调用方先占的（外置记忆块）；fixed 非聊天内容；
 *   utility new_chat_prompt + send_if_empty；chat 聊天记录（含按深度注入的条目）；examples 示例对话
 * @property {boolean} overflow    非聊天内容本身就超出了预算（这时聊天记录一楼都不发）
 * @property {number|null} droppedFrom   因超出预算没发的楼层：从第几楼（完整聊天记录里的楼层号，已加 chatOffset）
 * @property {number|null} droppedTo     到第几楼（含）。丢的总是最老的连续若干楼，所以 droppedFrom 就是传进来的第一楼
 * @property {number} droppedCount
 * @property {number} keptCount          传进来的楼层里没因预算丢掉的楼数
 * @property {number} droppedInjected    跟着被丢的按深度注入的消息条数
 * @property {number} droppedExamples    没发的示例块数
 * @property {boolean} droppedSendIfEmpty
 */

/**
 * assemble.js
 * @callback Assemble
 * @param {Object} args
 * @param {Preset} args.preset
 * @param {Card} args.card
 * @param {{name: string, description: string}} args.persona
 * @param {ChatMessage[]} args.chat                旧 → 新
 * @param {WorldInfoResult} args.worldInfo         调用方先跑完 scanWorldInfo 再传进来
 * @param {Variables} args.variables               会被原地修改（setvar）
 * @param {(msg: ChatMessage, depth: number) => string} [args.transformChat]
 *        聊天记录每一楼入 prompt 前的改写钩子（调用方在这里跑 promptOnly 正则）；默认返回 msg.content
 * @param {Date} [args.now]
 * @param {() => number} [args.rng]
 * @param {string} [args.macroSeed]     传给宏的 MacroContext.seed（pipeline.js 给 `卡id:存档id`）；不传 = {{pick}} 只看原文 + 偏移
 * @param {boolean} [args.stableRandom] 传给宏的 MacroContext.stableRandom
 * @param {number} [args.chatOffset]   chat[0] 在完整聊天记录里是第几楼（外置记忆截掉了前面的楼层时传）；
 *        只影响 Source.id（kind 'chat'）、日志和 budget 里的楼层号。默认 0
 * @param {number[]} [args.chatFloors]  chat[k] 在完整聊天记录里是第几楼（去掉了隐藏楼层，楼层号不再连续时传；给了就不看 chatOffset）。
 *        同样只影响楼层号；另外「开场白先替换一次」只对真正的第 0 楼做（chatFloors[0] === 0；没给 chatFloors 时 chatOffset === 0）
 * @param {ChatMessage[]} [args.macroChat]  宏（{{lastMessage}} 等）看到的聊天记录。默认 = chat。
 *        调用方传完整记录（含隐藏楼层、含被外置记忆折叠的楼层）：酒馆的这些宏读的是整个 chat，不是 coreChat
 * @param {Object} [args.authorNote]  这个存档的作者注释（ChatRecord.authorNote；不传 / 坏值 = 内置默认：空正文、每次都插、聊天内深度 4、system）。
 *        「这一轮插不插」按 macroChat（完整记录）里的用户消息数算；插的时候连同 worldInfo.anTop / anBottom 一起拼。规则见 author-note.js 文件头
 * @param {{maxContext: number, maxTokens: number, reserved?: number}|null} [args.contextLimit]
 *        上下文上限（酒馆的 openai_max_context / openai_max_tokens）。不传或 null = 不限，输出与没有这个功能时逐字节相同。
 *        reserved：调用方要另外插进去、但必须先占预算的 token 数（外置记忆块）。调用方用 resolveContextLimit 从设置 + 预设算出来
 * @param {(text: string) => number} [args.estimateTokens]  字数 → token 的估算函数，默认 tokens.js 的 estimateTokens
 * @param {{depth: number, role: 'system'|'user'|'assistant', text: string, src: Source}[]} [args.depthMessages]
 *        调用方另给的、按深度插进聊天记录的【单独一条】消息（现在只有外置记忆的记忆表格：深度 1、system）。走和作者注释 / 世界书 @深度
 *        同一套插入（同一深度里排在那些条目之上），但不和它们合并成一条、不跑宏（文字是我们自己生成的）；和别的注入条目一样在聊天循环里占预算，
 *        但放不下时只跳过它自己、更旧的历史照放（别的注入条目仍是「放不下就停」）。
 *        不传 / 空数组时输出逐字节不变
 * @returns {{messages: AssembledMessage[], log: AssembleLogEntry[], budget?: AssembleBudget}}  budget 只在有上限时才有
 *
 * 预算规则（详见 assemble.js 文件头「上下文预算」）：非聊天内容先占，聊天记录（连同按深度注入的条目）从新到旧放，
 * 放不下就停；示例对话用剩下的。只影响这一次发送，聊天记录本身一楼不删。
 *
 * 宏的求值顺序很重要：按 prompt_order 列表顺序逐条求值、共享同一个 variables，
 * 这样前面条目里的 {{setvar}} 才能被后面条目的 {{getvar}} 读到。未启用的条目不求值。
 */

// ───────────────────────────── 渲染 render.js ─────────────────────────────

/**
 * iframe 前端卡 → 宿主页面的桥。前端卡里调用的酒馆 / 酒馆助手 API 会通过 postMessage 落到这里。
 * @typedef {Object} FrameHost
 * @property {(method: string, args: any[], messageId: number) => any|Promise<any>} call
 *           处理一次 API 调用；不认识的方法 throw 或返回 undefined 均可。args 就是卡传来的参数，不追加任何东西
 *           （ui/frame-host.js 把 messageId 包成上下文 {kind:'message', messageId} 交给宿主方法；脚本沙箱用 {kind:'script', cardId, scriptId}，见那个文件头）
 * @property {(entry: {messageId: number, level: 'call'|'unimplemented'|'error'|'console', text: string}) => void} log
 *
 * 日志条目（ui.frameLog，手机 Settings 和「脚本」页共用一份，最多 500 条）：前端卡 {time, messageId, level, text}；
 * 酒馆助手脚本 {time, scriptId（认不出是哪个脚本时为 null）, scriptName, cardId, level, text}。level 还可能是 'warn' / 'unsupported'（脚本用：SmallTalk 做不到的事）
 */

/**
 * render.js
 * @callback FormatMessage         纯字符串变换，不碰 DOM 以外的全局状态
 * @param {string} text            已经跑完显示正则的文本
 * @returns {string}               净化后的 HTML
 *
 * @callback MountMessage          把 HTML 放进容器，并把其中的前端卡 <pre> 升级成沙箱 iframe
 * @param {HTMLElement} container
 * @param {string} html            formatMessage 的输出
 * @param {{messageId: number, host: FrameHost, eager?: boolean}} options
 *   eager（2026-12-11 性能修复第二批）：true = 这一楼的前端卡立刻建 iframe（chat.js 给最后一楼传）；默认晚建——先放 150px 的占位
 *   .smalltalk-frontend-pending（在原来的 .smalltalk-frontend 包裹里、「查看源码」照旧），#chat 里的观察器看到它接近视野（上下各 1.25 屏、停留 150ms）
 *   或 chat.js scrollChatToEnd → buildFramesInView 发现它在视野里时，才经唯一入口 render.js createFrame 建 iframe；建好不回收。
 *   建的那一刻才 host.call('getContextSnapshot')，所以快照是建的时候最新的；没建的收不到 emitFrameEvent。
 *   localStorage smalltalk.eagerFrames = '1' 时恢复全部立刻建（逃生开关）。getFrameStats() 多了 pending（还没建的占位数）
 * @returns {void}
 */

// ───────────────────────────── 回复开头的思考 reasoning.js（2026-12-08） ─────────────────────────────
// 模型写在回复正文开头的 <think>…</think>（或 <thinking>…</thinking>）。规则（纯函数 reasoning.js splitReasoning，酒馆 strict 模式 + 三处补充）：
//   只认开头（前面可以有空白）；不分大小写；开头连着的几段都认；只有结尾 </think>（前面没有任何开头标签）→ 结尾之前全算思考，但只认模型真这么输出的形状
//   （第一个结尾标签后面到行尾只有空白或文本结束、不在行内代码里、它前面没有 <details / <div / <table / 代码围栏；流式中标签后还没收到换行先不认）——误认会把正文当思考静默丢掉；
//   还没闭合 → 全算思考、正文为空（open）；空块 = 没有思考、只去掉标签；正文中间的不处理。正文 = 原文从 offset 起的后缀（只去开头空白，不 trim 末尾）。
// 【不存字段】：ChatMessage.content 里的原文一个字不改（不写 extra.reasoning，jsonl 导出 / 备份 / 编辑框 / 前端卡和脚本读到的消息 / 聊天内搜索都是原文）。
// 拆分只发生在三个出口（都在 ui/pipeline.js，判断 = 开关开着 && 不是用户楼）：
//   显示：displaySplit → 思考画成 .mes_block 里 .mes_text 上方的 <details class="mes_reasoning_details">（ui/reasoning-block.js，默认收起，纯文字），
//         正文（displayText / displayMapOf / displayMapFor）照常跑显示正则、Markdown、前端卡，结果和「原文本来没有思考块」逐字相同；
//         划线的来源位置加上 offset 仍是原文偏移（思考块不在 .mes_text 里，在里面选字不出划线按钮）；Clippings 的「原貌」同样画收起的折叠块。
//   发送：promptContent → computePrompt 的 transformChat 在提示词正则【之前】去掉（= 酒馆 add_to_prompts: false），世界书扫描也不看它；
//         没闭合的（生成停在想到一半）照发原文。上下文上限按去掉后的字数算（assemble 算的就是发出去的内容）。
//   外置记忆：memory.js turnCleaner 先 promptContent 再跑正则；「回复太短直接当摘要」按去掉后的正文算；已有摘要不重压。【另】压缩模型自己的输出（逐轮 / 合并段）一律先 reasoning.js dropLeadingThinking 去掉开头思考、不看开关；只剩思考（没闭合或去掉后为空）= 这一轮失败，不存摘要（2026-12-10）。
// 开关：localStorage['smalltalk.splitThink']，只在关掉时写 '0'（默认开；酒馆的 auto_parse 默认关）。关掉 = 三处都按原文，和以前一模一样。
//   行为开关（当前选择类）：不进备份，data-inventory.js LOCAL_STORAGE_PREFS 登记。
// 震动反馈（2026-12-15）：localStorage['smalltalk.haptics']，只在关掉时写 '0'（默认开，不存键；再打开 = 删键）。src/ui/haptics.js 是叶子模块（haptic(kind) / hapticsOn / setHaptics / hapticsSupported），时长表 HAPTIC_MS 在文件顶部；
//   设备偏好（data-inventory.js LOCAL_STORAGE_PREFS 登记）：不进备份、恢复不动、不发给模型、镜像不写；navigator.vibrate 不存在时设置里不出现开关、haptic() 什么都不做。
// 用户追加的标签名：localStorage['smalltalk.thinkTags']（规范化的逗号分隔字符串，空 = 不存键；reasoning.js thinkTags / normalizeThinkTags：
//   只收字母数字下划线连字符中日韩文字、1–32 字、不分大小写去重、不含 think / thinking、最多 12 个）。追加的名字和内置两组走同一套规则，RP 和手机都认，也不进备份。
// 手机（Chat / 朋友圈 / 头像描述）：一律去掉、从不显示（reasoning.js stripThinking：上面的规则 + 正文里别处成对的也去掉），不受开关管。

// ───────────────────────────── 模型 llm.js / server.mjs ─────────────────────────────

/**
 * llm.js
 * @callback Generate
 * @param {{role: Role, content: string, name?: string}[]} messages
 * @param {{onDelta?: (textSoFar: string) => void, signal?: AbortSignal, model?: string, promptCache?: boolean}} [options]
 *   promptCache：false = 不加提示缓存标记（GlobalRecord.promptCache）；请求体里只在 false 时才带 promptCache: false
 *   usageLog：false = 这次的用量不报给 setUsageListener 的监听（手机聊天用，不顶掉「拼装」页的「上次请求」）；调用方自己的 onUsage 照常调，
 *     两样都没有时连用量都不取。不进请求体（2026-11-28 手机第一步加）
 * @returns {Promise<string>}  完整回复
 *
 * @callback CheckHealth
 * @returns {Promise<{ok: boolean, claudePath: string|null, error?: string}>}
 *
 * HTTP 接口（server.mjs，仅监听 127.0.0.1）：
 *   GET  /api/health    → {ok, claudePath, error?}
 *   POST /api/generate  请求体 {messages, model?, promptCache?: false}；响应为分块纯文本流（text/plain; charset=utf-8），
 *                        promptCache 没带 = 开：OpenAI 兼容接口经 OpenRouter 调 anthropic/ 模型时，转发前加 1 小时缓存标记
 *                        （openai-shared.js applyPromptCache；网页版 llm-direct.js 同一条规则）；别的接口 / 模型请求体不变。
 *                        出错时状态码非 2xx，响应体为 {error}
 */

// ───────────────────────────── 存储 store.js ─────────────────────────────

/**
 * store.js：IndexedDB 上的键值封装，值用结构化克隆（可以存对象 / Blob）。
 * @callback StoreGet   @param {string} key  @returns {Promise<any>}  不存在返回 undefined
 * @callback StoreSet   @param {string} key  @param {any} value  @returns {Promise<void>}
 * @callback StoreDel   @param {string} key  @returns {Promise<void>}
 * @callback StoreKeys  @param {string} [prefix]  @returns {Promise<string[]>}
 */

// ═════════════════════════════ 第二阶段 ═════════════════════════════

// ───────────────────────────── 多卡多存档 ─────────────────────────────
//
// 三层：卡 → 存档（每张卡可以有多个）；另有一层全局。
// 运行时的 `state`（见 app 的状态模块）形状不变：state.card / state.avatar / state.chat / state.variables
// 永远指向「当前卡的当前存档」。存档层只负责：启动时把当前卡和存档装进 state、改动后写回各自的键、切换。
// 这样拼装、渲染、记忆这些模块完全不用知道有多卡多存档这回事。
//
// IndexedDB（库 smalltalk，表 kv）的键布局，schema 版本 2：
//   'meta'                     → StoreMeta
//   'global'                   → GlobalRecord
//   'card:<cardId>'            → CardRecord
//   'chat:<cardId>:<chatId>'   → ChatRecord
//   'preset:<presetId>'        → PresetRecord（多预设，后加的；global 里只存 activePresetId）
// 版本 1 是单独一个键 'state'（把上面所有东西打包在一起）。迁移规则见 MigrateV1。
//
// 实现过程中追加的（数据丢失复核之后）：
//   'cardvars:<cardId>' → CardVars（酒馆助手脚本的运行时数据：脚本变量、角色卡变量；2026-11-23 第 2 期加，见 CardVars）
//   'index:<cardId>'  → {cardId, chats: {[chatId]: {name, count, updatedAt, createdAt, hl?}}}
//                       每张卡的存档目录，和存档写入在同一个事务里维护；缺失或对不上时自动重建
//                       hl：这个存档有几条划线（ChatRecord.highlights，2026-11-28 加），有才写；摘抄页靠它只读有划线的存档（migrate.js indexEntry）
//   'state.v1.bak'    → 迁移时旧数据里有认不出的内容才会写：旧 state 的完整备份，不会被自动删除
//   StoreMeta.v1Fingerprint   已迁移过的旧 state 的指纹，用来识别「旧版本标签页又写了一次 state」
//   CardRecord.usedAt         上次使用时间（ISO），卡片切换器排序用
//   ChatRecord.greeting       {index, text, vars}：这个存档是用哪条开场白建的，用来判断它是否「没动过」
//
// 草稿（「还没存档的新对话」，2026-12-08 用户定：看开场白不存档，发了消息才存档）：
//   - 什么时候进草稿：点「新对话」（archive.js newChat）、刚导入 / 新建一张卡（addCard）、打开一张一个存档都没有的卡（activateCard，
//     包括启动、切卡、备份恢复后的落点）、删掉了当前卡的最后一个存档（deleteCurrentChat）。
//   - 运行时：persist.draft = true（只在内存里，state.js）；state.card / chat / variables 照常是「当前卡的当前聊天」（形状不变），
//     persist.chatId 是【将来建档时用的那个 id】（进草稿时就生成，建档前后不变：脚本 getCurrentChatId、随机宏的种子都对得上），
//     persist.chatMeta 照常有 name / createdAt / greeting（markGreeting 记的基线）。
//     存储里没有这条 'chat:'、'index:' 目录里没有它、CardRecord.activeChatId 不指向它（新卡是 null；已有存档的卡还指着原来那个）。
//     liveChats / Meetup 的树里没有它；改名 / 删除当前存档对它提示「还没保存过」。
//   - 建档（state.js buildWrites → promoteDraft）：任何一次保存时发现草稿「不再只是开场白」就建——只有开场白那一楼（或 0 楼）且文字和基线一样、
//     那一楼上除了 role / name / content / variables 没有别的键、没有划线、没有作者注释，才算还是草稿（draftPristine）。于是用户发消息、空着点发送拿到回复、
//     手动模式贴回复、隐藏开场白、在开场白上划线、写作者注释、脚本 / 前端卡改了聊天内容，都会在那次保存里建档，
//     和那次的改动同一个写入批次（要么都在、要么都不在；写失败照普通保存的规矩下次重写）。局部变量和楼层变量（ChatMessage.variables）【不算】改动（很多卡一打开就写变量），
//     建档时随存档一起写。建档时名字 / 时间按那一刻重新起（newChatRecord 的默认名规则），id 不变，activeChatId 这时才指向它；不重发酒馆事件。
//   - 离开草稿（切存档 / 切卡 / 再点新对话 / 导入聊天记录 / 刷新）：直接没了，不留存储痕迹（applyCardChat 不带 draft 就清掉标记）。
//     刷新后：有存档就回到 activeChatId 那个；一个都没有就又是草稿。
//   - 只读 / 停止保存时草稿里点发送直接拒绝（chat.js send）。整体备份导出读的是存储，草稿不在里面。
//   - 酒馆事件：进草稿时照新对话发（CHAT_CHANGED、CHAT_CREATED、first_message）；建档时不再发。
//   - 以前点「新对话」留下的、只有开场白没动过的旧存档照旧是普通存档，不自动删。
//   - 人设（ChatRecord.personaId）：草稿里换人设不算动过、不建档；建档时记下那一刻的人设。进草稿时人设不动（新存档没有记录）。
//   - 换开场白（2026-12-09 起，照酒馆「第 0 楼的 swipe 就是开场白」）：开场白那一楼左下角的翻页「◀ 2/5 ▶」（chat.js updateSwipeControls，
//     data-fk greet-prev / greet-next / greet-count；两头绕回，同酒馆 PRISTINE_GREETING），只在 archive.js greetingPager 说该翻时出现：
//     聊天只有开场白一楼、是草稿且 draftPristine，或者是上面那种没动过的旧存档（untouched），卡有 2 个以上开场白。聊过的存档没有（换开场白就点「新对话」）。
//     翻页 = chat.js setGreetingAt：原地换第 0 楼（宏替换 → 永久正则，局部变量不清），同时把 greeting 基线换成新的（markGreeting），发 MESSAGE_SWIPED(0)；
//     草稿翻多少次都还是同一个草稿（id 不变、不发 CHAT_CHANGED、不建档），旧存档原地改第 0 楼、不另开存档。前端卡 setChatMessages({message_id: 0, swipe_id})
//     在这两种状态下走同一个函数；草稿里前端卡 / 脚本用 setChatMessages 改写第 0 楼文字也把基线跟着换（算「显示开场白」的一部分，不建档）——
//     以前这两条都会让第 0 楼和基线对不上，一换就建档（用户反馈的「只是换开场白就多出存档」）。刷新后草稿没了，回到第一个开场白。
//     以前「存档」页的开场白下拉框 #greeting-select 去掉了：节点还在 index.html 里（一直 hidden、没有选项，读它的地方都当第一个开场白）。
//     脚本副本里第 0 楼的 swipe_id / swipes（script-sync.js mirrorMessage）仍按「这一楼没有候选」给 0 / [当前文字]，没跟着翻页。
//   - 编辑开场白（2026-12-20，用户定）：greetingPager(1) 不是 null 时（上面那两种「没聊过」，1 个开场白的卡也算）在聊天页点第 0 楼「编辑」
//     = 改卡里那一条开场白（chat.js greetingEditTarget / saveGreetingEdit）：编辑框里是卡里的原文（带宏；第 0 楼存的是宏替换 + 永久正则之后的样子，
//     不能拿它写回卡），保存 = ../card-writer.js setGreetings 写回 greeting.index 对应的槽位 + 第 0 楼按新开场白原地重建（同 setGreetingAt，
//     基线跟着换），发 MESSAGE_EDITED(0) / MESSAGE_UPDATED(0)。所以草稿不建档、旧存档仍 untouched，翻页器还在，「新对话」用改后的。
//     保存成空的拒绝；只读 / 停止保存 / 恢复中 / 生成中拒绝（草稿也拒，改的是卡）。聊过的存档编辑第 0 楼照旧只改这一楼、不碰卡。
//     「拼装」页就地编辑第 0 楼（prompt-edit.js）没走这条，仍是改楼层（草稿会建档）。
//
// 分支（每楼操作按钮里的「分支」，archive.js branchChat；酒馆 bookmarks.js branchChat）：当前存档第 0..i 楼深拷贝成同一张卡下的新真存档（不是草稿）并切过去，原存档不动，
//   名字「<原名> 分支」（重名加 (2)…；酒馆是「- Branch #N」）。消息整条带（候选、隐藏、楼层变量、记忆字段）；作者注释 / personaId / greeting / stHeader 原样带
//   （stHeader.chat_metadata.integrity 去掉、main_chat 记原名）；分支不带划线（免得 Clippings 里同一段话重复）；局部变量带【当前值】（回不到那一楼时的值）。
//   外置记忆合并段被截断点切开 → invalidateBeforeTruncate 拆掉，成员回到待压缩，不发请求。草稿里点分支只提示。不记酒馆的 extra.branches 名单；切存档发 CHAT_CHANGED，不发 CHAT_CREATED（同酒馆）。
//   branchChat(i, epoch, {swipe}) 的 swipe（2026-12-13）：第 i 楼正在用候选查看器看第 k 个候选时传 k。只在新存档的拷贝上 selectSwipe(k) + invalidateTurnAt
//   （同最后一楼真换候选：这一轮的摘要 / 记忆表格改动 / 「原文改过」作废、合并段拆掉，回到待压缩）；楼层变量 / MVU 按候选各一份，自动用 k 那份；原存档不动。
//   不传 / k 就是选中的那个 / 越界 = 原来的行为。
//
// 旧楼层的候选查看器（2026-12-13，chat.js peekSwipe / peekedSwipe）：≥ 2 个候选、不是最后一楼、不是第 0 楼的回复楼，名字行里一个「◀ k/n ▶」，只改显示。
//   查看状态【只在内存】（chat.js 里一个 Map：楼号 → {epoch, 消息对象, k}），没有存储字段、没有偏好键：不 save、不改 ChatMessage 的任何字段
//   （content / swipeId / swipes 都不动）、不作废记忆、不动变量 / MVU、不建档、不发 MESSAGE_SWIPED 等事件；拼装 / 发送 / 搜索 / Clippings 只认选中的候选。
//   刷新、切存档、整页重画、这一楼的消息对象换了或成了最后一楼 → 回到选中的候选。查看期间行上有 class mes-peeking：这一楼划线不画、不能新划；
//   编辑先回到选中的候选。
//   第 0 楼（开场白）聊过之后也有同一个查看器（2026-12-14，chat.js peekCands / peekGreetingAt / peekedGreeting，同样的 data-fk peek-*，只在内存、同一套只读规矩）：
//     候选 = 第 0 楼消息自己存的 swipes（≥ 2 个，酒馆 jsonl 导入的）；否则 = 这张卡的开场白（first_mes + alternate_greetings 去空，每个过宏替换〔变量用副本〕→ 永久正则），
//     内容等于第 0 楼现存内容的那个是「真正的」，对不上（改过字 / 导入的）= [真正的, ...卡里全部]、真正的排第一。第 0 楼不是角色回复（用户消息 / 不是开场白建的且名字不是这张卡）、
//     卡只有 1 个开场白时没有；archive.js greetingPager 还认为能翻（草稿 / 没动过、只有开场白一楼）时是真换开场白的 greet-* 箭头、没有查看器，两套控件不同时出现。
//     分支：branchChat(0, epoch, {greeting:{text,index}}) 新档第 0 楼就是正在看的开场白（meta.greeting 跟着换），变量 / MVU 初始值不重算（带原第 0 楼的）。
//     翻页器和操作图标同一个显示条件：非最后一楼展开时不显示，折叠后才出现；折叠后有查看器的楼占两行（第一行名字 + 楼层号，第二行左翻页器、右操作图标；style.css .mes_peek 一节）。
//     例外：正在看别的候选（.peeking）时展开也留着；折叠着点翻页器会自动展开这一楼；翻回选中的后展开状态下又不显示。
//   说明书卡的翻页按钮在聊过的存档里 = 第 0 楼的查看器临时翻到那一页（guide-nav.js goPage → peekGreetingAt）并滚进视野、折叠着先展开；不弹「翻不了页」。
//   MigrateV1 的返回值多一个 discarded: string[]（被丢弃内容的说明；非空时调用方要留备份）
//
// 说明书卡（「帝pseek」，2026-12-09；纯规则 src/guide-card.js，界面 src/ui/guide-card.js，内容 presets/guide-card.json + presets/guide-card-avatar.jpg）：
//   - 就是一张普通的角色卡（CardRecord 没有新字段）：存储、切换、删除、导出、备份都和别的卡一样。身份兼版本号 = 卡 JSON 里 data.extensions.smalltalk_guide 是正数
//     （guideVersionOf / isGuideCardRaw；原样留在 Card.raw 里，导出 / 备份 / 酒馆来回都不丢，所以导出再导入的副本也算）。【不按名字认】：改了名还是它，用户自己的同名卡不是它。
//   - 版本更新：启动时（同下面「自动放」的时机和前置条件）每张带标识的卡版本比 presets/guide-card.json 小 → archive.js replaceCardContent 原地换掉卡的内容和头像
//     （同「更新那张卡」的 updateCardContent：保留 id / 时间 / 存档 / activeChatId / worldDisabled），不切卡、不提示；当前卡是草稿时第 0 楼换成新开场白。
//   - 自动放（initGuideCard，app.js 启动末尾调，不 await）：localStorage 'smalltalk.guideCardPlaced' 不是 '1'、标签页能写（不是只读 / 被顶掉 / 停止保存 / 恢复中）、
//     现在没有带标识的卡 → 读 presets/ 的两个文件 → archive.js addCard(parsed, avatar, {asNew: true, quiet: true, switchTo: 没卡状态且聊天区为空})，成功才记标记；
//     已经有带标识的卡 → 只记标记。被拒 / 读不到文件：不弹提示、不记标记，下次启动再试。标记记下后永不再自动放（删了不回来）。
//     switchTo: false = 只加不切：只写一条 'card:<新id>'（和「更新同名卡」给非当前卡写记录同一个 store.set），state / 当前卡 / 当前存档不动。
//     没卡的新用户：和导入一张卡一样切过去，进草稿（第一个开场白，0 个存档）。
//   - 开场白是一本 7 页的说明书（版本 4 起；版本 8 换成现在的七页，版本 9 只改第 1 页文字，版本 10 两个折叠块默认都收起，版本 11 只改一句世界书）：第 1 页快速配置（两个 details 折叠块）+ 目录、第 2–6 页内容页、第 7 页 Feedback。翻页按钮 [翻页:页码|字]（guide-nav.js guidePageScript，
//     ui/guide-nav.js goPage）= chat.js setGreetingAt，在 archive.js greetingPager 认为能翻时真的翻（草稿 / 没动过的旧存档）；聊过的存档里临时翻过去看（第 0 楼查看器，见上面，不改历史）。
//   - Meetup「导入」菜单的「导入说明书」（import-menu-guide）：每次打开菜单现查，没有带标识的卡才出现；点了 = importGuideCard（addCard asNew，切过去）。
//   - 测试开关：cookie smalltalk_test_no_guide=1（browser-tests/harness.mjs setNoBootPhone 默认放）= 不自动放；「导入说明书」不受它管。
//   - 不发任何模型请求。卡里的世界书：一条常驻「总目录」，24 条资料只按词触发（扫描深度 1：只看用户刚发的那条），另有好感度两条。
//   - 带路按钮（src/guide-nav.js 名单 GUIDE_DESTS + 内置替换规则，ui/guide-nav.js 收尾和导航）：当前卡是说明书卡时，ui/pipeline.js displayScripts 在显示正则之后
//     把 AI 输出里单独一行的 [带路:代号]、以及任意位置的短字写法 [带路:代号|跳转]（短字只能是 GUIDE_SHORT_LABELS 里的词；开场白版面里用）
//     换成 <button data-fk="guide-go" data-go="代号" [data-short]>；卡自带的显示正则（「星卷」两条）先把整条开场白排成版面，带路这一步在它之后；只改显示（原文 / 发送 / 搜索 / 编辑不变），
//     划线照显示正则的规矩（按钮上的字对不上原文）。点了只导航（openSettings / openPhoneApp / 右侧面板页签），不写存储、不发请求。别的卡不生效。
// 写入约束：同一个浏览器配置下同时只允许一个标签页写（Web Lock 'smalltalk-writer'），其余标签页只读。
//   只读时手机里要自己说清楚（2026-12-02）：persist.readOnlyByLock = 只读的原因是「在别处也开着」；state.js readOnlyText() 给一句原因 + 办法，
//   手机状态栏上有常驻的「只读」标记（phone.js addReadOnlyMark），不靠页面顶上的横幅（窄屏下被手机盖住）。
//   只读页面等锁（archive.js waitForWriterLock，2026-12-02）：只有页面看得见时才排队（切后台 / 冻结 / 离开时撤掉，回前台再排），排到了立刻放锁再整页刷新接手；
//   不在原页面里转可写（新页面先拿锁再从存储读，不带旧内存状态）。为什么：后台被冻结的只读页面排在队列里会拿走在写页面重载时放出的锁，前台新页面就一直只读。
//   顶走写入权（steal，2026-12-02，用户定的；允许丢掉被顶页面正在保存 / 生成的东西）：
//     · 只有两种情况 steal：点了「更新」的页面重新加载出来（pwa-ui.js startUpdate 打标记）、用户在只读提示里点「在这里用」并确认（writer-takeover.js）。
//       标记在 sessionStorage 'smalltalk.stealOnBoot'（{at, why}，一分钟内有效），同一键在 localStorage 里也放一份当退路（20 秒有效，writer-takeover.js LOCAL_TTL_MS：
//       系统 WebView 类浏览器点「更新」重新加载会换一个新 WebView，sessionStorage 不跟过去；localStorage 那份只有看得见的页面才读走），新页面启动时读到立刻清掉；ifAvailable 重试到时限还拿不到、页面又看得见，才用 {steal: true}。
//       普通的打开 / 刷新不 steal；后台被重载的页面不 steal。两个页面不会自动互相顶（只有上面两种情况 steal，且每次加载最多一次）。
//     · steal 来的、或正常拿到锁的页面，读数据之前先 store.js claimWriter：把自己的写者令牌写进键 'writer'（steal 时一定写；平时只在有旧值时换掉）。
//     · 被顶的页面（archive.js writerLockLost；入口：持锁请求的 Promise 以 AbortError 拒绝，或存储层发现令牌对不上）同步地：
//       store.js revokeWrites（之后任何写事务开不出来——检查和 db.transaction() 之间没有 await；进行中的写事务 abort）→ state.js loseWriteAccess
//       （persist.readOnly / readOnlyByLock / writerLost = true，清防抖保存，abort RP 生成）→ 派发 window 事件 'smalltalk:writer-lost'（手机生成 abort、手机只读标记重画）
//       → 横幅 + 提示条（带「在这里用」）→ 像普通只读页面一样等锁。
//     · 存储层兜底：每个写事务第一步读 'writer'，有值且不是自己的令牌 = 中止整个事务并 revokeWrites（锁被 steal 的通知是跨进程异步的，兜住通知到之前那一小段）。
//       写入权丢了之后 store.transact 改用 readonly 事务（只读用途照常能用，要写就以 WriterLostError 拒绝）；写失败的 WriterLostError 不当成「保存失败」报错。

/**
 * @typedef {Object} StoreMeta
 * @property {2} version
 * @property {string|null} activeCardId
 */

/**
 * 全局层：和哪张卡无关的东西。「当前用哪个预设」放这里（和酒馆一样，换卡不用重新选预设）。
 * 预设本体不在这里，在各自的 'preset:<id>'：发消息时会重写 global，不能每次把所有预设都重写一遍。
 * 运行时 state 上仍是 state.preset / state.presetName（指向当前预设），由 state.js 映射到 PresetRecord。
 * 旧形状（多预设之前）：没有 activePresetId 这个键，而是 preset: Preset|null + presetName: string。
 *   启动时升级：先写 'preset:<新id>' 并读回校验，成功后才把 global 改成新形状；失败则 global 原样不动，照旧用里面的预设。
 *   preset 为 null 时不建记录。重复执行时复用内容一字不差的已有记录，不会多出重复的预设（migrate.js planPresetMigration）。
 * @typedef {Object} GlobalRecord
 * @property {string|null} activePresetId  当前预设的 PresetRecord.id；null = 用内置默认预设（DEFAULT_PRESET）
 * @property {ExtraBook[]} books   额外导入的世界书（不是角色卡内嵌的那本）。开关 / 生效范围 / 绑定的规则见下面 ExtraBook
 * @property {RegexScript[]} globalRegex
 * @property {{name: string, description: string, remark?: string}} persona   永远是【当前人设】的副本；运行时 state.persona 的形状不变，其它模块只读它
 * @property {{id: string, name: string, description: string, remark?: string}[]} [personas]   多人设列表（可选，纯逻辑在 personas.js）
 *   remark（备注，2026-11-22 加）：只用来在「人设」页的列表上区分重名的人设；不发给模型，宏、拼装、前端卡都不读它。
 *     【默认不写】：空备注时对象上没有这个键（不用备注的人存储形状不变）。规范化（personas.js cleanRemark，读档 / 改 / 导入 / 恢复都走）：
 *     不是字符串 → 没有；换行类字符压成空格；去首尾空白；最长 MAX_REMARK（200）字，超出截掉。
 *     对应酒馆 power_user.persona_descriptions[头像].title（public/scripts/personas.js getUserAvatarBlock 读、editPersonaTitle 写），
 *     人设文件导入导出、酒馆整体备份 zip 导入都带着它。它是内容的一部分：判重时名字 + 描述 + 备注一起比。
 * @property {string} [activePersonaId]   personas 里当前那一项的 id。切存档时会跟着那个存档记的人设换（ChatRecord.personaId「人设跟着存档走」）
 *   这两个字段【默认不写】：只有一个人设时存储里只有 persona，和以前一模一样；用户新建第二个人设时才写入
 *   （现有 persona 变成第一项）。defaultGlobal() 不带它们——migrate.js 的 isPristineGlobal（备份的「空浏览器」判定也用它）
 *   靠「global 等于默认值」判断用户是否改过设置，给默认值加字段会弄坏它。
 *   对齐规则（读档和每次保存前，personas.js alignPersonas）：persona 与 personas 里当前项对不上时【以 persona 为准】，
 *   更新那一项（旧版本页面只改 persona 的情况）；activePersonaId 指向不存在的项时退回第一项（persona 也变成它的副本），列表不丢。
 *   删到只剩一个时两个字段照旧保留。整体备份导出整个 global，所以多人设自然跟着备份走。
 *   恢复整体备份到已有数据的浏览器：三个字段一起和本机的取并集（名字 + 描述 + 备注都相同的跳过；没有备注 = 空备注），本机当前人设永远不变，
 *   合并后仍只有一个人设时照旧不写 personas / activePersonaId。activePersonaId 是「当前在用的选择」：导出时不写进备份
 *   （导出前先 alignPersonas 把 persona 对齐进列表），恢复到空浏览器时当前人设 = 列表里第一个。
 * @property {Note[]} [notes]   便签（src/notes.js 纯逻辑，src/ui/tab-notes.js 界面，挂在「人设」页下方的「便签」一节；以前是单独的「便签」页签）。顺序就是显示顺序。
 *   【默认不写】：一条都没有时没有这个字段（删光了也把字段删掉），理由同 personas——不用便签的人存储形状不变，isPristineGlobal 不受影响。
 *   不发给模型（assemble / pipeline 不读它），前端卡的 iframe 也拿不到（frame-host.js 只暴露聊天和变量）。
 *   读档时（state.js setNotesField）过一遍 normalizeNotes：形状不对的条目丢掉、缺的补默认值、重复的 id 换新的。
 *   整体备份：跟着整个 global 走。恢复到已有数据的浏览器时【永远追加】（弹框怎么答都一样；backup.js unionContent，
 *   标题 + 内容相同的跳过——不看是否完成，保留本机那条的状态；id 撞了换新的）；空浏览器时按备份里的来（先规范化）。
 *   备份里没有 notes / 不是数组 = 备份里没有便签，本机的不动。
 *   单独的导出 / 导入：界面精简（2026-11-22）后界面上没有了（按钮只留「删除已完成」）。Markdown 任务列表的读写函数
 *   （notesToMarkdown / parseNotesMarkdown / mergeNotes，文件大小上限 MAX_NOTES_FILE_BYTES 2 MB）还在 notes.js 里。
 *   新增：多行文本块，一行一条（notes.js splitNoteLines：空行忽略）。
 * @property {true} [notesHideDone]   【已废弃】以前「便签」页的「隐藏已完成」开关（当前选择，不进整体备份）。2026-11-22 界面精简时去掉了：
 *   界面不再读写它，读到旧值忽略，不主动清理。仍在 OPTIONAL_GLOBAL_KEYS / SELECTION_KEYS 里，所以旧值照旧不进备份、存储里没有时 state 上也删掉。
 * @property {Record<string, string|number>} globalVariables   对应 Variables.global
 * @property {WorldInfoSettings} wi
 * @property {{enabled: boolean, model: string, keep: number, batch?: number, summaryLen?: number, mergeEvery?: number, table?: true}} memory
 *   table：「记忆表格」开关（2026-12-11，src/memory-table.js）。只认 true，关着不写这个键。属于「设置」，跟着 memory 进整体备份、
 *   恢复到已有数据时跟「外置记忆设置」那句问话走（backup.js 整个 memory 对象去掉 modelRef 后就是设置，不用另外登记）。
 *   开着（且 enabled）时：逐轮压缩顺便填表（max_tokens 多 500）、表格作为单独一条 system 插在聊天记录深度 1（最后一条消息之前，Assemble 的 depthMessages）
 *   发给聊天模型，记忆块不变；关着时两样都和以前逐字相同
 *   mergeEvery：「每 x 条记忆再次压缩」（记忆再压缩，src/memory-fold.js 文件头「合并段」）。属于「设置」，和 summaryLen 一样跟着 memory 进整体备份、
 *   恢复到已有数据时跟「外置记忆设置」那句问话走。【默认不写】= 不做（界面上留空 / 0 / 乱填都是删掉这个键）。
 *   读入容错 mergeEveryOf：不是正整数 = 0（不做），1–3 按 4，超过 200 按 200。改它不动已有的合并段，只影响之后的合并
 *   batch：外置记忆「攒一批再滑动」的批大小（src/memory-fold.js）。【界面已隐藏，固定 10（2026-11-22 用户定）】：
 *   运行时（ui/memory.js foldChat）一律按 MEMORY_BATCH_DEFAULT = 10 算，存储 / 整体备份里残留的别的值被忽略（不改写存储）；
 *   界面不会再写这个键。foldCut 本身仍认 memory.batch，只为让单元测试验证各种批大小。
 *   summaryLen：每条摘要的目标字数（写进压缩提示词「不超过 N 个字」）。属于「设置」：跟着 memory 一起进整体备份、恢复到已有数据时跟「外置记忆设置」那句问话走。
 *   【默认不写】：没有这个键 = 60（MEMORY_SUMMARY_LEN_DEFAULT，也就是这项设置出现之前写死的值）。读入容错：summaryLenOf——
 *   不是正整数一律当 60，超过 1000 按 1000。改它【不】让已有摘要作废，只影响之后压的
 * @property {true} [stableRandom]   「拼装」页的开关：{{random}} / {{roll}} 在同一存档里固定结果（见 MacroContext.stableRandom）。
 *   【默认不写】（OPTIONAL_GLOBAL_KEYS）：只认 true，关掉就删掉这个字段。属于「当前在用的选择」：不进整体备份，恢复时永不从备份拿
 * @property {false} [promptCache]   「拼装」页的开关：经 OpenRouter 调 Anthropic 模型时自动加 1 小时缓存标记（openai-shared.js applyPromptCache）。
 *   【默认不写】= 开；只有关掉时写 false（OPTIONAL_GLOBAL_KEYS），别的值一律当作开、下次保存时删掉。属于「当前在用的选择」：不进整体备份
 * @property {{mode: 'preset'|'custom'|'off', maxContext: number}} [contextLimit]
 *   上下文上限：'preset'（默认）跟随当前预设的 openai_max_context；'custom' 用 maxContext；'off' 不限。
 *   旧数据没有这个字段，读进来时用 state 里的默认值（migrate.js DEFAULT_CONTEXT_LIMIT；不在 defaultGlobal() 里）。只影响发送，不删聊天记录。
 *   页面第一次保存就会把默认值写进来，所以 isPristineGlobal 把「等于默认值的 contextLimit」视同没有
 *   另外（2026-12-08）：当前聊天模型的接口报了实际上下文（Endpoint.modelCtx）时，生效上限再按它的 85% 封顶（三种模式都是，包括「不限」），
 *   「拼装」页写明来源；这一层不存进 contextLimit（换模型 / 刷新模型列表就跟着变）。
 * GlobalRecord 里【不该出现】card / avatar / chat / variables（migrate.js NON_GLOBAL_KEYS，属于当前卡 / 存档）和 __proto__ / constructor / prototype
 * （UNSAFE_KEYS）。万一存储里的 global 带着它们（手改的备份等），state.js 读档时跳过、不赋给 state；备份恢复在计划阶段就丢掉。
 * @property {boolean} manual
 * @property {string} model
 */

/**
 * 一本额外世界书（GlobalRecord.books 的元素）。纯逻辑在 src/books.js，界面在 src/ui/tab-world.js。
 * 世界书有两种：卡自带的（CardRecord 里的 card.worldEntries，只对这张卡生效，没有下面这些字段，只有一个整本的开关 Card.worldDisabled）和额外世界书（这里）。
 * 两种书的名字也不该重：「世界书」页按「书名 + uid」对触发结果，改名时也查卡自带那本的名字（ui/tab-world.js renameBook）。
 * 对应酒馆的三种「选中」：全局选中的世界书（settings.json world_info_settings.world_info.globalSelect）≈ 启用 + scope 'all'；
 * 角色卡绑定的主世界书（卡的 data.extensions.world）≈ 启用 + scope 'cards' + cards 里有那张卡；聊天绑定的（chat_metadata.world_info）没有对应。
 * @typedef {Object} ExtraBook
 * @property {string} name          书名。额外世界书之间不重名（导入同名文件 = 替换、导出文件名、条目上的 book 都用它）；改名时重名会被拒绝
 * @property {WorldEntry[]} entries
 * @property {false} [enabled]      false = 关掉，对谁都不生效。【缺省 = 启用】：只有关掉时才写；读档时 false 以外的值（true / 字符串 / 数字……）一律当作启用
 * @property {'cards'} [scope]      'cards' = 只对 cards 里的卡生效。【缺省 = 'all'，对所有聊天生效】：只有 'cards' 时才写；别的值一律当作 'all'
 * @property {string} [byScript]   （2026-12）这本书是这张卡（CardRecord.id）的脚本经世界书接口新建的；只有这种书脚本能整本删（ui/worldbook-host.js）。用户自己建 / 导入的书不写
 * @property {string[]} [cards]     绑定的卡（CardRecord.id）。scope 为 'cards' 时一定有（可以是 [] = 没有绑定任何卡 = 对谁都不生效）；
 *                                  scope 为 'all' 时只有非空才留着（记住以前绑过的卡，切回「只对指定的卡」不用重绑）。
 *                                  读档时不是数组当作 []，里面不是字符串 / 空串的丢掉，重复的只留一个
 *   为什么要显式的 scope，不用「cards 为空 = 所有聊天」：绑定的卡被删光时，这本书必须变成对谁都不生效，而不是悄悄变成对所有聊天生效。
 *   默认值时三个字段都不写：没用过这个功能的人，存储里的书和以前一模一样（规范化在 books.js normalizeBookScope，migrate.js cleanBooks 调它，
 *   读档 normalizeGlobal、恢复备份都经过这里）。
 *   是否生效（books.js isBookActiveFor，ui/pipeline.js allEntries 用它挑参与拼装的书）：enabled !== false 且（scope 不是 'cards' 或 cards 含当前卡 id）。
 *     当前卡 = persist.cardId；还没有任何卡时只有 scope 'all' 的书生效。不生效的书不参与世界书扫描，「世界书」页照样能看能改。
 *   删卡（ui/archive.js deleteCard）：所有书的 cards 里去掉这张卡的 id（books.js unbindCardFromBooks），和删卡在同一个事务里写 global；
 *     变空的书保持 scope 'cards'，不删、不变成所有聊天。
 *   导入单个世界书文件：全新的书 = 启用、所有聊天（不写这三个字段），排在最后；和已有的书同名 = 【只换条目】，
 *     旧书的开关、范围、绑定、在列表里的位置都保留（books.js replaceBookEntries；用户把它设成「只对卡 A」后拖入更新过的文件，不该突然对所有聊天生效）。
 *   酒馆整体备份 zip：按酒馆里的关系定（tavern-convert.js applyWorldRules，见「和酒馆整体互通」一节）。
 *   整体备份：三个字段跟着书走（是内容的一部分）。恢复时判重不看它们（books.js bookContent：去掉 name、这三个字段、条目上的 book）；
 *     重复时保留本机那本和它的开关、范围，备份里那本 scope 'cards' 的绑定换算成本机的卡 id 后并进本机那本的 cards（本机那本也是 'cards' 时）；
 *     新加进来的书（含空浏览器）cards 按卡 id 的映射换算（backup.js planBackupImport 的 cardIdMap），映射不到的丢掉。
 *   导出成酒馆格式（单本导出、tavern-convert.js buildTavernExport）：只序列化 entries，不带这三个字段（酒馆不认）。
 *     不会因为一本书只绑定了某张卡就去改那张卡导出时的 extensions.world（那会改动卡的原始数据）。
 */

/**
 * 一条便签（GlobalRecord.notes 的元素，src/notes.js）。
 * 认识的是下面六个字段；不认识的字段（以后的版本加的）规范化时原样带着（只挡 __proto__ / constructor / prototype），
 * 旧版本打开、保存一次不会把它们丢掉。Markdown 导出只写标题、内容、是否完成。
 * @typedef {Object} Note
 * @property {string} id          我们生成的 id
 * @property {string} title       单行：\r \n、U+2028 / U+2029、U+0085、\v、\f 都压成空格（notes.js oneLine，新增 / 改标题 / 读档 / 导入 / 导出都用它）。
 *                                可以是空的（编辑时清空了）：Markdown 里写成「- [ ]」，读回来仍是空标题
 * @property {string} body        详细内容，多行，可以为空
 * @property {boolean} done       打勾了没有
 * @property {number} createdAt   毫秒时间戳
 * @property {number|null} doneAt 打勾的时间（毫秒时间戳）；没完成时为 null
 */

/**
 * 「用户数据清单」（src/data-inventory.js，代码 + 注释）：全局记录的每个字段、以及全局记录以外的每一种存储键，
 * 各登记一行：是什么、哪一类、进不进整体备份、恢复到已有数据的浏览器时怎么处理、有没有单独的导出导入。
 * test/data-inventory.test.mjs 会核对「实际会出现的全局字段」和清单一一对应（新加字段没登记 → 测试失败）。
 * 「全局字段有哪些」的来源：运行时 state 的初值（globalFromState / toGlobalV2 写出来的那些）+ migrate.js 的 OPTIONAL_GLOBAL_KEYS
 *（只在用到时才写进 global 的字段：personas / activePersonaId / notes / notesHideDone）。新加一个「默认不写」的全局字段时，要加进 OPTIONAL_GLOBAL_KEYS。
 * 清单里每个全局字段还分三类：「内容」（kind 'content'：恢复整体备份时永远取并集）、「设置」（'setting'：只有三样，恢复时问一句、答「是」才用备份的）、
 *「当前在用的选择」（'selection'：不进备份、永不从备份拿、空浏览器用默认值）。规则的代码在 backup.js「全局记录的三类字段」一节。
 */

/**
 * 一个保存下来的预设。导入预设文件 = 新增一条并切过去（同名不合并，名字后加「 (2)」区分）。
 * 预设页里对条目的开关 / 排序 / 编辑 / 增删改的是当前这条；只改内容时只写这一个键，切换预设时只写 global。
 * 在内置默认预设上第一次改动时，自动存成一条新记录（名为「默认预设（已修改）」）。
 * @typedef {Object} PresetRecord
 * @property {string} id         我们生成的 id，不是名字——同名预设可以并存
 * @property {string} name       给人看的名字，可改；导出文件名用它
 * @property {Preset} preset     酒馆预设的原始 JSON，不转换（导出就是把它原样下载）——唯一的例外是下面的清洗
 * @property {string} createdAt  ISO 时间
 * @property {string} updatedAt  内容或名字最后一次改动的时间
 *
 * 预设本体的清洗（src/preset-sanitize.js、migrate.js cleanPresetBody）：酒馆保存预设时会把连接信息写进去
 * （反代地址 reverse_proxy、反代密码 proxy_password、custom_url、附加请求头 / 请求体……，清单见 SENSITIVE_PRESET_FIELDS，另有按字段名的兜底规则）。
 * SmallTalk 不用它们（接口在「接口」页单独配置），所以：
 *   - 进入系统的每个入口都去掉它们：导入预设文件（importer.js）、酒馆 zip（tavern-convert.js）、整体备份恢复（backup.js planBackupImport，
 *     含旧形状 global.preset）、旧格式迁移（normalizeGlobal / planPresetMigration）、读档（state.js applyPresetRecord 装进内存时）；
 *     同时校正预设自带正则（extensions.regex_scripts）的字段类型；
 *   - 打开页面时（有写权限）把存储里每条 preset:* 的这些字段删掉写回（state.js scrubStoredPresets，只删清单里的顶层字段）；
 *   - 所有导出出口再去一遍：「预设」页的导出、整体备份 buildBackup、导出成酒馆目录 buildTavernExport；exportSelfCheck 还有第四类 'preset-sensitive' 兜底。
 * 只看顶层字段，不往 prompts / extensions 里钻。提示里只说类别，不出现值。
 */

/**
 * @typedef {Object} CardRecord
 * @property {string} id            我们生成的 id（uuid），不是卡名——同名卡可以并存
 * @property {Card} card           卡自带世界书的整本开关在这里面（Card.worldDisabled），跟着 state.card 一起存，不在 raw 里
 * @property {string} avatar        data URL，没有则 ''
 * @property {string} createdAt     ISO 时间
 * @property {string|null} activeChatId  这张卡上次停在哪个存档
 */

/**
 * @typedef {Object} ChatRecord
 * @property {string} id
 * @property {string} cardId
 * @property {string} name          给人看的名字，默认「角色名 - 日期时间」，可改
 * @property {string} createdAt     ISO 时间
 * @property {string} updatedAt
 * @property {ChatMessage[]} messages   旧 → 新。每轮的记忆摘要就挂在消息上（ChatMessage.memory）
 * @property {Record<string, string|number>} variables   对应 Variables.local（酒馆的 chat_metadata.variables）
 * @property {Object} [stHeader]    从酒馆 jsonl 导入时首行里我们不认识的字段，原样保留，导出时放回去
 * @property {{prompt: string, interval: number, depth: number, position: 0|1|2, role: 0|1|2}} [authorNote]
 *   这个存档的作者注释（2026-11-22 加；纯逻辑 src/author-note.js，界面 src/ui/author-note.js，拼装 assemble.js「作者注释」）。
 *   字段名 = 酒馆 authors-note.js metadata_keys 的键（prompt ↔ chat_metadata.note_prompt，interval ↔ note_interval……），
 *   取值照酒馆的数字编码：position 0 在主提示之后 / 1 聊天内 @深度 / 2 在主提示之前；role 0 system / 1 user / 2 assistant。
 *   【默认不写】：五个字段都等于内置默认值（空正文、interval 1、depth 4、position 1、role 0；AUTHOR_NOTE_DEFAULTS）时没有这个键——
 *     不用作者注释的人存储形状不变。改动时（state.js setAuthorNote）先规范化，变回默认就删掉。
 *   读入容错（author-note.js normalizeAuthorNote）：不是对象 / 某个字段类型或范围不对 → 那个字段用默认值；页面打开时（state.js applyCardChat）
 *     规范化后放进 persist.chatMeta，存储里的坏值等下次写这条记录时被换掉。
 *   运行时：当前存档的在 persist.chatMeta.authorNote（state 的形状不变），pipeline.js 读它传给 assemble。
 *   它算存档的【内容】：整体备份跟着存档走；判重（backup.js chatSig）在名字 + 消息 + 变量之外加上它——但只在规范化后不是默认值时才加，
 *     所以没有作者注释的存档（包括所有旧备份里的）签名和以前逐字相同。恢复时新加进来的存档的 authorNote 也规范化（默认值就删掉）。
 *   聊天文件（.jsonl）：导入时从头的 chat_metadata 里读那五个键（note_* 原值仍留在 stHeader 里），导出时写回（规则见 author-note.js writeNoteMetadata）。
 *   前端卡【读不到也改不了】它：frame-host.js 只给聊天记录和变量；酒馆助手里有没有对应接口没查，这次不做。
 *   宏 {{authorsNote}} 读的是它的正文原文（macros.js）。
 *   角色卡专属注释、默认作者注释（酒馆 settings.json 的 extension_settings.note）不做，见 author-note.js 文件头。
 * @property {Highlight[]} [highlights]
 *   这个存档里的划线（2026-11-28 加；纯逻辑 src/highlight.js，存取 ui/state.js「划线」一节；界面是第二段）。见下面「划线」。
 *   【默认不写】：一条都没有时没有这个键（删光了也删键）——不用这个功能的人存储形状不变。
 *   为什么挂在存档记录上、不挂在消息上：消息对象的形状不变，于是发给模型的内容、推给脚本沙箱 / 前端卡的聊天副本（getChatMessages、
 *     getContextSnapshot、script-host.js 的同步副本都只读消息）、.jsonl 导出天然都不带它；删存档时跟着没；跟着存档进整体备份。
 *   运行时：当前存档的在 persist.chatMeta.highlights（state 的形状不变；同作者注释，chatMeta 变了就重写这条存档记录，不更新 updatedAt）。
 *   读入容错（highlight.js normalizeHighlights，读档 state.js applyCardChat、恢复备份 backup.js planBackupImport 都走）：按这个存档的消息核对，
 *     楼号越界、候选号不存在、offset 超出那段原文、同一楼两端候选不同、长度为 0 的丢掉；from 在 to 之后的对调；id 缺 / 重复的补确定的 'hl-<下标>'。
 *   它算存档的【内容】（进备份、恢复时取并集、本机的不删不改），但【不参与存档判重】（backup.js chatSig 不看它，2026-11-28 用户定的）：
 *     恢复整体备份时，备份里的存档和本机某个存档除划线外完全相同 → 不新增存档，备份里的划线并进本机那个（highlight.js mergeHighlights）：
 *     - 备份里的先按那个存档的消息清洗（normalizeHighlights），坏的丢掉；
 *     - 位置相同（from / to 的楼、候选、offset 都相同，whole 也相同）算同一条，保留本机的（id、at、note）；本机那条没有 note 而备份的有 → 补上备份的 note；
 *     - 本机已有的一条不删、位置不改、顺序不变，新的接在后面；id 和已有的撞了换确定的 '<原 id>-<n>'；
 *     - 没有新东西可并 → 不写（不重写存档记录、不动 updatedAt），所以同一份备份导两遍第二遍全是跳过、零写入；
 *     - 被并入的存档只换 highlights：消息、变量、作者注释、名字、updatedAt 一律不变，目录条目的 hl 跟着重算；
 *       写入和恢复的其它记录在同一个事务里，读回不一致时整条换回写之前的（ui/backup.js doImport）；被并入的是当前存档时内存跟着换（state.js adoptRestoredHighlights）；
 *     - 备份里两个除划线外相同、都不在本机的存档：只进来第一个，后面的划线并进它；
 *     - 恢复到空浏览器：存档连同（清洗过的）划线原样进来。
 *   不发给模型；前端卡和脚本读不到也改不了；不进 .jsonl、不进酒馆 zip。
 * @property {string} [personaId]
 *   「人设跟着存档走」（2026-12-08 用户定）：在这个存档里最后用的是哪个人设（GlobalRecord.personas 里的 id）。存取在 ui/state.js「人设跟着存档走」一节。
 *   【默认不写】：没记过的存档（包括这个功能之前的所有存档）没有这个键；只有一个人设的用户（GlobalRecord 上没有 personas）永远不写——没有 id 可记，存储形状不变。
 *   - 切到一个存档（state.js applyCardChat：启动、切存档、切卡、导入聊天记录、删存档后落到下一个、恢复备份后的落点……全经过这里）：
 *     记的人设还在 → 全局的当前人设换成它（先换人设，再拆旧界面 / 发 CHAT_CHANGED / 渲染，所以脚本和第一次渲染里的 {{user}} 已经是新人设）；
 *     没有记录 / 记的人设已被删 / 只有一个人设 → 当前人设不动。这一步只改内存（换了人设之后 global 的 activePersonaId 跟着在下一次保存时写）。
 *     读入容错（personas.js chatPersonaId）：不是非空字符串、或者指向不存在的人设 → 从内存里的 meta 去掉（快照按去掉之后的记，不因此多写一次；
 *     存储里的旧值等这条记录因别的改动被写时换掉，和 authorNote / highlights 同一个规矩）。只读标签页里同样跟着换（只在内存里）。
 *     换了不提示（2026-12-11 用户定：这是默认行为，不用告知；以前会提示一句「人设换成了「X」」，state.js personaNotice，archive.js initArchive 结束后才打开）。
 *   - 什么时候写：① 手动换人设（人设页「用它」、新建人设、删掉了当前人设落到别的上；tab-persona.js commit → state.js notePersonaInChat）→ 当前存档改记新的；
 *     只改名字 / 描述 / 备注不算（记的是 id），导入人设文件不换当前人设、不算。② 存档里有了新内容（buildWrites：消息变了、或这是一条还没写过的存档）而还没有记录 → 记下现在的。
 *     ③ 草稿建档（promoteDraft）→ 记下建档这一刻的人设（和存档默认名里的人设名是同一个）。单纯切到一个没记录的旧存档看一眼不写任何东西。
 *   - 草稿：可以随便换人设（内存里的记录跟着改，草稿不落盘），【不算动过】（draftPristine 不看它），不触发建档。
 *   - 它是「当前选择」性质的状态，但存在存档上：跟着存档进整体备份；恢复时人设按内容判重、新加的换新 id，所以按内容换算成本机的 id
 *     （personas.js remapChatPersonas；本机正好有这个 id 的原样留着），换算不上就去掉这个键。【不参与存档判重】（backup.js chatSig 不看它）：
 *     只差记的人设的两个存档算同一个，跳过，本机那份不动。
 *   - .jsonl：对应酒馆的「把人设锁定到这个聊天」（public/scripts/personas.js，头的 chat_metadata.persona = 人设的头像文件名）。
 *     我们导出人设文件时给每个人设起的键是 smalltalk-<id>.png（personas.js personaAvatarKey），聊天文件用同一个：导出时有记录就写这个键，
 *     导入时只认得出 smalltalk-<id>.png（chatfile.js；这里没有这个人设就当没有）。酒馆原生人设的头像文件名和我们的 id 没有对应关系（导入酒馆人设时
 *     id 是新生成的），所以单个 .jsonl 里锁的酒馆人设认不出；酒馆整体备份 zip 导入时 settings.json 里有「头像文件名 → 人设」，tavern-convert.js 能换算。
 *   - 不发给模型；前端卡和脚本读不到这个字段（它们读到的是换过之后的当前人设）。手机 Chat 不用 RP 的人设，和它无关。
 */

// ───────────────────────────── 划线（src/highlight.js） ─────────────────────────────
//
// 在聊天记录里选中一段字划线（以后手机聊天的「收藏消息」、读书的划线也用同一套形状和函数）。只记位置、不存文字：
// 位置按【原文】（ChatMessage.content，或别的候选 swipes[k]）数，不按渲染后看到的字数——开关显示正则不影响位置。
// 选区怎么从渲染后的文字对回原文：highlight.js 文件后半「选区对回原文」（mapFloor / rangeFromSelection / rawToVisible）。

/**
 * 划线的一个端点。
 * @typedef {Object} HighlightPoint
 * @property {number} floor   第几楼（ChatRecord.messages 的下标，0 起）。楼没有稳定的 id，但删楼只有「删这一楼及之后」（和前端卡的任意单删），
 *                            删的时候划线跟着清理 / 挪楼号（highlight.js afterTruncate / afterDeleteFloors），所以下标是可靠的
 * @property {number} swipe   那一楼的第几个候选（= chatfile.js readSwipes(msg)?.id ?? 0）。没有候选的楼（用户输入、旁白、老消息）是 0——
 *                            和「没有 swipes 时等同于 [content]」一致，以后这楼有了候选，0 号就是原来那段字；老存档候选还在 st 里的也照 readSwipes 读
 * @property {number} offset  原文里的位置：UTF-16 下标（JS 字符串下标，0..length）。不用码点：浏览器选区、slice、比较新旧原文数的都是 UTF-16，
 *                            用码点就得处处换算。对照函数保证两端不切开 emoji（代理对）
 */

/**
 * 一条划线。区间左闭右开 [from, to)：同一楼时 from.offset < to.offset、两端候选相同；跨楼时 from.floor < to.floor，
 * from 那一楼从 from.offset 到楼尾、中间的楼整楼、to 那一楼从楼头到 to.offset（中间的楼按【现在显示的】候选算）。
 * @typedef {Object} Highlight
 * @property {string} id       我们生成的 id（读入时缺 / 重复的补 'hl-<下标>'）。只在这个存档内唯一
 * @property {HighlightPoint} from
 * @property {HighlightPoint} to
 * @property {true} [whole]    整楼（「收藏整条消息」用）：from / to 是同一楼同一候选、offset 都写 0（不看）；覆盖这一楼这个候选的全部原文，
 *                             编辑后【不删不移】（普通划线和改动段交叠就删掉）。只在是整楼时写 true
 * @property {string} [note]   备注（去首尾空白、最长 5000 字）；空 = 不写这个键
 * @property {number} at       建立时间（毫秒时间戳；读入时不是数字的当 0）
 * 不认识的字段原样保留（以后的版本加的），只挡 __proto__ / constructor / prototype。
 *
 * 规则（highlight.js 文件头逐条写着）：
 *   编辑后：新旧原文求公共前缀 + 公共后缀，中间是改动段；这条划线在这一楼上覆盖的部分全在改动段之前 → 不动；全在之后 → 平移；交叠 → 删掉。
 *     只看这一楼当时那个候选上的端点。入口：ui/chat.js applyMessageEdit（编辑、拼装页就地改）、ui/frame-host.js setChatMessages（含换开场白）
 *     → state.js highlightsAfterEdit。
 *   删楼：任一端在被删的楼里 → 删掉；其余的挪楼号。入口：chat.js deleteFrom（截断）、generateReply 失败时删占位、frame-host.js deleteChatMessages。
 *     界面上的「✕」（deleteFrom）2026-12-09 起每次都先弹页内确认框（只删最后一楼也问：「删除这一楼（第 N 楼）」/「删除第 i 楼到第 j 楼（共 n 楼）」，
 *     写明删了不能恢复、划线和记忆摘要一起删）；点确定后重新核对（存档没换、楼数和第 i 楼没变、没在生成 / 恢复、不是只读 / 停止保存）才删。
 *   换候选 / 重新生成：不动，按 swipe 号决定显示哪些（visibleHighlights：两端的候选都正好是现在显示的才显示）。
 *   原地换开场白（startChat）：当前存档的划线清空；开场白上划过线的存档不再算「没动过」（archive.js untouched），会新开存档。
 *   摘抄页删除 / 改备注（2026-11-28，可以跨存档、跨卡）：唯一入口 archive.js editHighlightsAcross(edits)，edits = [{cardId, chatId, remove?: id[], notes?: {id: 备注}}]
 *     （纯逻辑 highlight.js editHighlights）。当前存档改内存（state.js editChatHighlights）再落盘；非当前存档走 state.js writeStoredHighlights：
 *     【一个事务】里现读记录、按消息清洗后改、只换 highlights（一条不剩删键）、同一事务里重算目录条目——消息、记忆摘要、变量、作者注释、名字、updatedAt 一律不动。
 *     只涉及非当前存档的：不走存档层的 op，排在写入链（state.js writing）后面，【生成中也能做】。有当前存档的：在 op 里做；全成或全不成（当前存档那部分在事务失败时换回去）。
 *     拒绝（archive.js highlightEditBlocked）：只读标签页、停止保存之后、正在恢复备份、正在切换 / 上一个存档操作没做完——全拒；
 *       正在生成：里面有当前存档的划线就整批拒绝（「里面有当前存档的划线，等这次回复生成完」），只涉及别的存档的照做。
 *     生成中改别的存档为什么不会和别的写入互相盖（2026-11-28 分析）：
 *       - 生成只改 state（当前存档）：流式结束、失败删占位都是改 state.chat 后 save()，buildWrites 只写当前存档那一条记录、当前卡的目录、卡记录等，
 *         从不写别的存档的记录。别的存档的记录只有这几个写入者：这里、迟到的记忆摘要（state.js patchStoredChat）、改名、删存档、恢复备份。
 *       - 这里、patchStoredChat、改名（renameChat）都是「一个 IndexedDB readwrite 事务里先读再写」，范围重叠的事务由浏览器串行执行，
 *         后执行的读到的是先执行的结果，所以各自的字段（highlights / 消息上的 memory 和 updatedAt / name）都留得住；前两者还排在同一条写入链上。
 *       - 删存档、恢复备份走 op，op 先 flushNow = 等写入链，排在这次之后；存档删了之后这里读到 undefined 就跳过、不复活；恢复备份期间这里被拒。
 *       - 唯一被整份覆盖的是当前卡的目录（persist.index 每次保存整份写回）：拼得早、执行得晚的一次保存可能把这次改的 hl 计数盖回旧值，
 *         所以写完后更新内存里的目录条目并 save() 一次，最终是对的；中间那一下 hl 偏大只会让摘抄页多读一次记录，不会漏；划线本身在存档记录里，不受影响。
 */

/**
 * 「一组有序的文本」：位置运算只认它，不知道是不是 RP 存档（chatDoc(messages) 是存档的包装，textsDoc(texts) 是纯文本的包装）。
 * @typedef {Object} HighlightDoc
 * @property {number} count                                 有几段（楼）
 * @property {(floor: number, swipe: number) => string|null} text   这一段这个版本（候选）的原文；没有这个版本 = null
 * @property {(floor: number) => number} current            这一段现在显示的是哪个版本
 */

/**
 * 一楼的对照表（highlight.js mapFloor 的结果）：渲染后可见文字 ↔ 原文。
 * @typedef {Object} FloorMap
 * @property {string} raw        原文
 * @property {string} visible    可见文字（界面给的：.mes_text 里的文字节点按顺序连起来，跳过 <style> / <script> / 前端卡 .smalltalk-frontend）
 * @property {Int32Array} map    visible 的每个位置 → 原文位置；-1 = 对不上（正则替换出来的、markdown 生成的、多出来的空白）。单调递增
 * @property {Uint8Array} seen   原文的每个位置有没有被某个可见字对上（markdown 符号、标签这些就是 0）
 * @property {boolean} exact     差分在上限内算完了（false = 退回了贪心匹配，个别字可能认错）
 */

// ── 前端卡里的划线（2026-12-14；纯逻辑 highlight.js 第三部分，界面 ui/highlight-ui.js 文件头，iframe 那头 frame-stub.js「6. 划线」） ──
// 记法一个字都不变（仍是 Highlight：楼层 + 候选 + 原文位置），存储、备份、合并、编辑后平移、Clippings 都不动。
// 只是「选中 → 原文位置」「原文位置 → 画在哪」这两步在前端卡 iframe 里换了做法：iframe 是 sandbox、没有同源权限（不放宽），
// 主页面看不见里面的选区和文字，所以由桩报字、宿主在「这块源码的可见文字」里找。原文里没有的字（卡的脚本现生成的、正则模板生成的）划不了。
//   - 一条划线要么全在正文里，要么全在同一个前端卡里；跨正文和 iframe、跨两个 iframe 的选区浏览器本来就选不出来，也不接。
//   - 整楼划线、跨楼时整个盖住前端卡的那一楼：这一块整块可见文字都画（all）。
//   - 落在前端卡源码里的区间两端规整到可见字上（不切开标签 / 实体，highlight.js snapToFrameText）；存之前再核对一次：
//     按位置从原文切出来、去标签后必须正好是选中的字，否则不记。
//   - Clippings：列表 / 导出的文字和别的划线一样按位置切（sliceHighlight），前端卡里的划线显示成带标签的源码（用户定的，不另做可读文字）；
//     原貌（clip-look.js）里前端卡是静态占位，划线在里面时占位下面多一行被划的字（只对切出来的那一段去标签）并标亮；
//     围栏扫描每一楼只做一次（记在原貌的渲染缓存上），不随划线条数放大。
//
// 消息（都走 render.js 原有的那条 postMessage 通道：{smalltalk: true, frameId, kind, …}；宿主收的时候先核对来源是这个 iframe 的窗口、frameId 对得上，
// 再交给 highlight-ui.js；桩收的时候核对来源是父窗口、frameId 对得上）：
//   桩 → 宿主（宿主一律当不可信数据：限长、只当字符串比较 / 数字用、不插进页面、不执行）
//     {kind: 'hlready'}                      桩准备好了（DOMContentLoaded）。宿主回一份 hl（iframe 晚建、重建后都靠它）
//     {kind: 'hlsel', text, before, after, nth, count, sum, top, bottom, right}
//                                            选区变了（selectionchange 去抖 150ms，鼠标按着时不报；和上次一样不重报）。text = 选中的字（规范化空白：
//                                            空白折叠成一个空格、去首尾；最多 5000 字，超了截成 5001 让宿主拒），'' = 选区没了；before / after = 前后各 48 字；
//                                            nth = 这段字在整份规范化文字里是第几处（0 起）；count = 一共几处；sum = 整份规范化文字的指纹（FNV-1a）；
//                                            top / bottom / right = 第一个矩形的上沿、最后一个矩形的下沿和右沿（iframe 视口坐标，给按钮定位）
//     {kind: 'hlclick', id, x, y}           点在已画的划线上（没在选字、没点在链接 / 按钮 / 表单上）。宿主只认上次发给这个 iframe 的 id
//   hlsel / hlclick 只在「用户此刻确实在这个 iframe 里操作」时才认（2026-12-14 复核后加，highlight-ui.js userInFrame）：主页面的焦点在这个 iframe 上
//   并且有用户激活（navigator.userActivation.isActive）；否则当没收到（不摆按钮、不弹浮层、不清主页面的选区）。按钮 / 浮层的坐标夹在这个 iframe
//   露出来的那块里；iframe 触发的备注浮层不自动聚焦备注框。桩在松手（mouseup / touchend）时无条件再报一次。
//     {kind: 'hlpainted', spots: [{id, y}]} 画完了：每条画出来的划线第一行的纵坐标（iframe 里的坐标）。跳转 / 闪一下用
//   宿主 → 桩
//     {kind: 'hl', marks: FrameMark[], line, flash}   要画的全部（整份替换；内容没变不重发）。line / flash = 当前主题 --hl-line / --hl-flash-bg 的计算值
//     {kind: 'hlflash', id}                  让这条闪一下（1.6 秒）
//     {kind: 'hlunselect'}                   清掉 iframe 里的选区（划完了 / 点了主页面别处）
//   「可见文字」两边的拼法必须一样：<body> 里的文字节点按顺序连起来，跳过 script / style / noscript / template / title / textarea / iframe / noembed / noframes / xmp；
//   宿主那边是对源码做分词（highlight.js htmlVisible，不执行、不加载），桩那边是 TreeWalker。找「是哪一处」两边同一套规矩（highlight.js pickOccurrence /
//   桩 hlFind）：指纹一样（卡的脚本没改过字）就直接按 nth（count 也要对得上）；不一样 = 两边总处数必须相同，且紧挨着的前文（48 字）或后文完全相同的
//   恰好一处，否则不记 / 不画（划错比拒绝糟得多：卡的脚本现生成的同样的字不能被记到原文那一处上）。桩那边卡的脚本改了 DOM：MutationObserver 去抖 400ms 重画，每份 hl 最多 5 次，不常驻。
//   上限：源码 ≤ 40 万字（FRAME_SEL_MAX 等常量在 highlight.js）、一次选中 ≤ 5000 字、数「第几处」最多 2000 处、一份 hl 最多 500 条。

/**
 * 一个前端卡的对照表（highlight.js frameMap）：iframe 里的可见文字 ↔ 原文位置。
 * @typedef {Object} FrameMap
 * @property {string} visible     可见文字（源码分词的结果，见上）
 * @property {string} norm        规范化后的可见文字（空白折叠、去首尾）
 * @property {Int32Array} idx     norm 的每个字 → visible 的下标
 * @property {Int32Array} back    visible 的每个字 → norm 的下标（去掉的首尾空白是 -1）
 * @property {number} sum         norm 的指纹
 * @property {Int32Array} rs      visible 的每个字 → 它在原文里的起点（实体是整段的起点；对不上原文 = -1）
 * @property {Int32Array} re      同上，终点（不含）
 * @property {number} rawMin      这个前端卡的源码在原文里的范围 [rawMin, rawMax)
 * @property {number} rawMax
 * @property {Int32Array} mi      对得上原文的可见字的下标（升序）；mrs / mre 是它们的原文起止。mono = 这些原文位置单调递增（是的话原文 → 可见字用二分）
 * @property {Int32Array} mrs
 * @property {Int32Array} mre
 * @property {boolean} mono
 */

/**
 * 宿主发给桩的一条「画哪段」。
 * @typedef {Object} FrameMark
 * @property {string} id        划线 id
 * @property {true} [all]       整块都画（这时没有下面的 text 等）
 * @property {string} [text]    规范化后的字（≤ 5000）
 * @property {string} [before]  前文（≤ 48）
 * @property {string} [after]   后文（≤ 48）
 * @property {number} [nth]     第几处（0 起）
 * @property {number} [count]   宿主这边一共几处（指纹不一样时桩要求自己这边也是这么多处）
 * @property {number} [sum]     宿主算的指纹；和桩自己的一样才用 nth
 * @property {boolean} note     有备注（画双线；跨楼的只在最后一段）
 */

/**
 * ChatMessage 在第二阶段新增的可选字段（基础定义在文件开头）：
 * @typedef {Object} ChatMessageExtra
 * @property {string} [sendDate]  ISO 时间
 * @property {string[]} [swipes]  这一楼的所有候选回复（酒馆的 swipes）。只在 AI 回复上有意义；swipes[swipeId] 是 content 的副本。
 *                                 content 才是当前候选的唯一真相：任何 swipe 操作之前、以及导出时，先把 content 写回 swipes[swipeId]。
 *                                 我们生成的回复一写完就带上 [content]（同酒馆 saveReply）；没有时等同于 [content]。
 * @property {number} [swipeId]   当前显示 / 发送的是第几个候选（酒馆的 swipe_id），0 起
 * @property {Object[]} [variables]   楼层变量（酒馆助手 getVariables({type:'message'})、getChatMessages 返回的 data；酒馆聊天文件每行的 variables），
 *                                 每个候选一份，下标同 swipes。【默认不写】：前端卡 / 脚本第一次写这一楼的楼层变量时才有（script-sync.js setMessageVars）。
 *                                 从酒馆 .jsonl 导入的消息原来的值在 st.variables 里：读的时候两处都认，第一次写时从 st 提升到这里；导出 .jsonl 时写回 variables。
 *                                 不发给模型，不碰记忆（改它不作废摘要）
 * @property {Object} [st]        从酒馆 jsonl 导入时这一行里我们不认识的字段（swipe_info、force_avatar、
 *                                 插件数据、extra 里的其它键……），原样保留，导出时放回去。
 *                                 例外：swipe 操作会读写 st.swipe_info / st.extra / st.send_date 等（每个候选各一份，照酒馆换进换出），
 *                                 规则见 src/chatfile.js 的 swipe 小节。
 *                                 老存档（导入时还没拆出 swipes）的 swipes / swipe_id 仍在 st 里：readSwipes 能读，第一次滑时 ensureSwipes 提升出来。
 */

/**
 * 酒馆聊天文件（.jsonl）互转。纯函数，不碰 DOM / IndexedDB，Node 里可测。
 *
 * 文件格式（以酒馆 1.19 实际写出的文件为准，不要只信这段注释，去读源码和 data/default-user/chats/ 下的真实文件）：
 *   第 1 行（头）：{ user_name, character_name, create_date?, chat_metadata: { variables: {...}, ...其它 } }
 *   之后每行一条消息：{ name, is_user, is_system, send_date, mes, extra: {...}, swipes?, swipe_id?, swipe_info?, ...其它 }
 *
 * 字段对照：
 *   头.chat_metadata.variables        ↔ ChatRecord.variables
 *   头.chat_metadata.note_*（五个）     ↔ ChatRecord.authorNote（导入时读出来，原值仍留在 stHeader 里，导出时只改和 authorNote 对不上的键）
 *   头的其余部分                        ↔ ChatRecord.stHeader（原样）
 *   行.name / mes / send_date          ↔ ChatMessage.name / content / sendDate
 *   行.is_user（及 extra.type）         ↔ ChatMessage.role —— 具体规则由实现者对照酒馆源码确定并写进注释
 *                                        （注意酒馆里 is_system 的真实含义，以及旁白消息是怎么标记的）
 *   行.is_system（真值）                ↔ ChatMessage.hidden = true（隐藏楼层，不进 prompt）。导入的行 is_system 原值仍留在 st 里，
 *                                        导出时只在和 hidden 不一致时改写（取消隐藏会把 st.is_system 改成 false），保证没动过的行往返不变。
 *                                        规则见 src/chatfile.js 文件头。
 *   行.extra.smalltalk.memory / memoryError ↔ ChatMessage.memory / memoryError
 *   行.extra.smalltalk.memoryStale     ↔ ChatMessage.memoryStale（「原文改过」；只认 true。在酒馆里改了原文再导回来不会自动打上——酒馆不知道这个标记）
 *   行.extra.smalltalk.memoryRaw       ↔ ChatMessage.memoryRaw（「这一轮发原文」；只认 true。换候选时 swipe_info 里带回来的旧副本丢掉，标记留在消息上）
 *   行.extra.smalltalk.memoryMerged / memoryIn ↔ ChatMessage.memoryMerged / memoryIn（记忆再压缩；只看形状：对象 / true。
 *                                        在酒馆里删楼、换候选之后导回来，数不齐成员的段在打开存档时被清掉，那几轮重压——不做指纹，同 memory 的已知局限）
 *                                        （放在 extra 下我们自己的命名空间里；酒馆会原样保留 extra 中不认识的键）
 *   行的其余部分（含 extra 里其它键）     ↔ ChatMessage.st（原样）
 *
 * 往返要求：酒馆文件 → parse → serialize 得到的每一行，JSON 语义上与原行相同
 *（键顺序可以变；我们新加的 extra.smalltalk 只在有记忆时出现）。
 *
 * @callback ParseChatFile
 * @param {string} text   .jsonl 全文（可能是 \r\n 换行，可能有空行、尾部换行）
 * @returns {{name: string, userName: string, characterName: string, createdAt: string|null,
 *            messages: ChatMessage[], variables: Record<string, string|number>, stHeader: Object, authorNote: Object|null}}
 *          authorNote：头里的作者注释（author-note.js noteFromMetadata；全是默认值 / 没有 = null，调用方 null 时不写 ChatRecord.authorNote）
 *          坏行不要让整个导入失败：跳过并在返回值里另给 warnings: string[]
 *          另给 hiddenCount: number —— 酒馆里被隐藏的楼数（导入后仍是隐藏的）。
 *          （以前叫 hidden，含义是「酒馆里隐藏、这里照常发送」；含义变了，所以换了名字，免得旧提示文字说错话）
 *
 * @callback SerializeChatFile
 * @param {ChatRecord} chat
 * @param {{userName: string, characterName: string}} names
 * @returns {string}   .jsonl 全文，\n 换行，末尾带一个换行
 */

/**
 * 版本 1 → 2 迁移。纯函数：给旧的 state 对象，返回要写入的各条记录；由调用方负责落盘。
 * 规则：
 *   - 旧 state.card 非空 → 一条 CardRecord + 一条 ChatRecord（messages = state.chat，variables = state.variables.local）
 *   - 旧 state.card 为空但 state.chat 非空 → 仍然要保住聊天：建一张名为 Assistant 的空卡挂着它
 *   - 其余字段进 GlobalRecord（variables.global → globalVariables）
 *   - 旧数据里没有的字段用当前默认值补齐
 * 落盘顺序：先写完所有新键并读回校验，最后才删除旧的 'state' 键；中途失败则旧键必须原封不动。
 *
 * @callback MigrateV1
 * @param {Object} oldState
 * @param {{now: Date, newId: () => string}} deps
 * @returns {{meta: StoreMeta, global: GlobalRecord, cards: CardRecord[], chats: ChatRecord[]}}
 */

// ───────────────────────────── 酒馆的人设备份文件（「人设」页的导出 / 导入，src/personas.js） ─────────────────────────────
// 对应酒馆 public/scripts/personas.js 的 onBackupPersonas（导出）/ onPersonasRestoreInput（恢复）。
/**
 * @typedef {Object} PersonasFile
 * @property {Object<string, string>} personas   头像文件名 → 人设名字。我们没有头像，导出时键是 smalltalk-<人设 id>.png（单人设时 smalltalk-current.png）
 * @property {Object<string, {description: string, position: number, depth: number, role: number, lorebook: string, title: string, connections?: Array}>} persona_descriptions
 *           酒馆新建人设时（initPersona）写入的字段：position 0（IN_PROMPT）、depth 2、role 0、lorebook ''、title ''（connections 是后来加的可选字段）。
 *           导出时 description、title 取我们的（title = 备注，没有备注时 ''），其余填这些默认值；导入时只读 description 和 title，其余丢弃
 * @property {string|null} default_persona       酒馆的「默认人设」（新开聊天时自动选中的）。导出恒为 null：我们的「当前人设」不等于它；导入时忽略
 * 字段对照：我们的 {name, description, remark} ↔ 酒馆的 personas[键]、persona_descriptions[键].description、persona_descriptions[键].title。
 * 一个文件里可以有多个人设：「人设」页的批量导出把勾选的几个写进同一个文件（exportPersonasFile 的 ids）。
 * 酒馆恢复的校验：personas 和 persona_descriptions 都得是对象（我们的 looksLikePersonasFile 同样要求，并排除数组）。
 * 导入是合并：名字、描述、备注都相同的跳过，其余新增，不覆盖、不切换当前人设（mergePersonas）；card.js 的 detectJsonKind 把它认作 'personas'。
 */

// ───────────────────────────── 备份文件 ─────────────────────────────
//
// 手机 Settings「整体备份」一节：「备份全部数据」写出、「从备份恢复」读入的 .json
// （src/backup.js 纯函数，src/backup-crypto.js 加密，src/ui/backup.js 读写存储和弹框）。用途是换设备。
// 整体备份就是全部，没有勾选：所有卡和存档、所有预设、全局设置、接口列表。只读标签页也能备份（备份存储里已保存的内容）。
// 不导出 'meta'、'index:*'（都能重建）、旧版本的 'state' / 'state.v1.bak*'。
// 记录原样搬运：不认识的字段（包括以后 GlobalRecord 新加的设置项）一起带上，导入时也原样写回。
//
// API key 和加密：
//   网页版（direct）：接口和 key 都在这个浏览器里，备份默认带上 key（endpoints[].apiKey）。
//   本地服务版（server）：key 在服务端，页面读不到（有意的隔离），备份里的接口只有名字、地址、模型名单。
//   备份里【只要有一个非空 apiKey】：必须设密码（至少 8 个字符），整个 BackupFile 的 JSON 加密成 EncryptedBackupFile；
//     文件名 smalltalk-备份-含APIkey-谨慎传播-YYYYMMDD-HHMM.json。
//   不含 key：密码可选。留空 = 明文 BackupFile，文件名 smalltalk-备份-YYYYMMDD-HHMM.json；
//     设了密码 = EncryptedBackupFile（hasKeys: false），文件名 smalltalk-备份-已加密-YYYYMMDD-HHMM.json。
//   底线：导出的文件里永远不出现明文 key。下载前还有一道自检（src/backup.js exportSelfCheck，结构断言为主）：
//     设了密码 → 必须是只有已知头部字段 + data 的加密容器、头部合法、hasKeys 与实际相符；没设密码 → 不含 key、任何一层都没有 apiKey 键。
//     附加：在非密文部分（加密文件的头部 / 明文全文）搜每个 ≥8 字符的 key 的原样和 JSON 转义形式。不通过就不下载。
//   读明文文件时（parseBackup 不带 fromEncrypted），接口项里的 apiKey 一律丢掉并在结果 notes 里提示一句；
//   只有从加密容器里解出来的备份（parseBackup(text, {fromEncrypted: true})）才保留 apiKey。
//
// 恢复：
//   加密的文件 → 先弹密码框（可重试；取消 = 什么都不做）→ 解密 → 之后和明文备份走同一条路。
//   「空的浏览器」（src/backup.js isEmptyForRestore：没有 card:* / preset:*、内存里没有占位卡、global 是出厂默认
//     （migrate.js isPristineGlobal）、网页版下还要没有任何用户加的接口）= 换新设备：内容和三样设置按备份恢复，不弹任何选择框，
//     当前在用的选择用默认值（见下面 global 一节），并自动落在备份里原来的当前卡和存档上；
//     拿到存档锁之后用同样的输入（含接口）再核对一次，期间有了数据就中止、什么都不写。
//   备份 global 里的 NON_GLOBAL_KEYS 和 UNSAFE_KEYS 在计划阶段丢掉，摘要里说一句「N 个字段已忽略」。
//   已有数据：下面的「只新增」规则；备份里有可应用的设置时弹框问一句。
//   恢复进行中整页盖着「正在恢复…」的遮罩（ui/backup.js withRestoreOverlay：其它元素 inert、键盘事件在捕获阶段吞掉，结束一定撤掉）。
//   读回校验失败而撤销也失败时停止保存（stopSaving），页面顶上提示「恢复没有完整完成，请刷新页面」。
//   接口（planEndpointImport，2026-12-10 改成按条数）：按规范化后的 baseUrl 分组，同一地址备份里 N 条、本机已有 M 条：
//     先用备份里带 key 的条目给本机同地址没 key 的接口补 key（一条 key 只补一个、一个接口只被补一次；名字和模型名单不动），
//     剩下的备份条目按顺序先抵掉本机已有的条数（跳过），多出来的新建（带 key、再写回模型名单）。空浏览器 = 备份几条建几条；恢复两次不增多。
//     备份里的去重（cleanBackupEndpoints）：带 key 的按「地址 + key」，不带 key 的不去重（同中转站多个 key 的接口都保留）。
//     「同地址」= 规范化后的字符串完全相等（同主机不同路径、大小写、:443 都不算）。新建的和本机已有接口重名 → 名字加「（来自备份）」。
//     一个接口失败不影响其它；结果摘要里说明新建、补 key、跳过、失败各几个，并逐个列出新建接口的主机名（URL.host，国际化域名是 punycode）
//     和带不带 key，从不出现 key 本身。
//     走的都是 llm.js 现成的 createEndpoint / updateEndpoint（网页版导出的带 key 备份也能恢复到本地服务版）。
//
// 导入只新增：每张卡 / 存档 / 预设都换新 id（ChatRecord.cardId、CardRecord.activeChatId、global.activePresetId 跟着换）。
// 「内容相同」就不新建（重复导入幂等）：
//   卡   = normalizeCard(卡本体，去掉 worldDisabled 开关) + 头像 相同（不看 id / createdAt / usedAt / activeChatId）→ 存档并进已有的那张卡，
//          本机那张卡的 worldDisabled 不动
//   存档 = 名字 + messages + variables 相同（键顺序无关）→ 跳过
//   预设 = 预设本体 JSON 一字不差 → 跳过；名字相同内容不同 → 新的加「 (2)」
// global 里分三类（逐个字段见 src/data-inventory.js，规则的代码在 src/backup.js「全局记录的三类字段」）：
//   内容（人设、额外世界书、全局正则、便签、全局变量）：【永远取并集】，不管弹框怎么答。判重只比内容（src/backup.js「内容取并集」一节）：
//     人设 = 名字 + 描述；世界书 = 去掉 name、enabled / scope / cards、条目上的 book 后的整本内容（重名不同内容的两本都留、后一本加「 (2)」，
//       摘要提醒可能重复发给模型；绑定的换算与并入见 ExtraBook）；
//     全局正则 = 去掉 id、origin（运行时标签）、disabled（开关）后的脚本（id 撞了换新的）；便签 = 标题 + 内容（不看是否完成）；
//     全局变量 = 按键（本机已有的键保留本机的值）。备份里缺失 / 形状不对 / 空 = 当作没有，本机的不动；不是对象的书 / 条目 / 正则丢掉并计入跳过。
//   设置（SETTING_KEYS：外置记忆设置——不含压缩用的接口和模型、上下文上限 contextLimit、世界书扫描设置 wi）：
//     已有数据：备份里有形状对的（settingsInBackup）才弹框，只问一句「是否应用备份中的……？」（是 / 否 / 取消）；答「是」才用备份里的。空浏览器：直接用。
//   当前在用的选择（SELECTION_KEYS：activePresetId、activePersonaId、chatModel、旧字段 model、manual、notesHideDone、stableRandom、promptCache，
//     以及 memory 里的 modelRef / model / openaiModel）：导出时不写进备份（globalForBackup），恢复时永不从备份拿（旧备份里带着也忽略）；
//     空浏览器用默认值：预设 = 恢复进来的预设里的第一个（没有 = 内置默认）、人设 = 列表第一个、两个模型引用不写（读档时补默认引用，不自动选模型）、
//     手动模式关、「隐藏已完成」关、缓存开关默认。以前的 refEndpoints / planModelRefs / 模型弹框都去掉了；旧文件里的 refEndpoints 读时丢掉。
//   已有数据时新 global 的底子是本机的（备份里不认识的字段不带）；空浏览器时底子是备份的（不认识的字段照带，向前兼容）。
//   新的 global 和卡、存档、预设在同一个写入事务里落盘、一起读回校验；没有任何变化时不写。
//   所有弹框都在拿锁、写入之前；点取消 = 什么都不写。
// version 比我们认识的新、format 不对、cards 不是数组 → 整个拒绝；单条记录坏了 → 跳过并在结果里说明。
// 原子性、读回校验、失败回滚、拒绝条件（只读标签页、生成中、切换中、预设操作中）同上一版，见 src/ui/backup.js 文件头。

/**
 * @typedef {Object} BackupFile
 * @property {'smalltalk-backup'} format
 * @property {1} version
 * @property {string} exportedAt               ISO 时间
 * @property {GlobalRecord|null} global        存储里的 'global' 原样（从没保存过则 null；可能是旧形状，导入时会转成新形状）
 * @property {PresetRecord[]} presets
 * @property {{card: CardRecord, chats: ChatRecord[], vars?: CardVars}[]} cards
 *           vars：这张卡的 'cardvars:<cardId>'（2026-11-23 第 2 期加，可选；没有 / 形状不对 = 没有）。version 仍是 1：老版本读到会忽略这个字段
 * @property {{name: string, baseUrl: string, models: string[], apiKey?: string}[]} [endpoints]   可选：接口列表（没有 id / hasKey / ready）。
 *           只含用户自己加的 OpenAI 类接口，内置的 Claude Code 不导出；没有接口就没有这个字段。version 仍是 1：老版本读到不认识的字段会忽略。
 *           apiKey：只有网页版导出、且这个接口填了 key 时才有；有它的备份一定是加密的（见上）。本地服务版导出的永远没有这个字段。
 *           读文件时（parseBackup）形状不对不拒绝整个文件：不是数组 → 当作没有，坏的项丢掉，只取 name / baseUrl / models（加密来源再加 apiKey）。
 * @property {{chat?: string, memory?: string}} [refEndpoints]   【已废弃】以前的版本导出时记下两个模型引用指向的接口地址，空浏览器恢复后自动指回去。
 *           接口和模型现在是「当前在用的选择」，不进备份、不自动选：新版本不再写它，读旧文件时（parseBackup）直接丢掉。
 */

/**
 * 加密的备份文件（src/backup-crypto.js）。解密后得到的是 BackupFile 的 JSON 文本（UTF-8）。
 * @typedef {Object} EncryptedBackupFile
 * @property {'smalltalk-backup-encrypted'} format
 * @property {1|2} version              1 = 加密的是 JSON 的 UTF-8；2（2026-12-02）= 加密的是 JSON 的 UTF-8 再 gzip（见「备份文件的压缩」）
 * @property {string} exportedAt          ISO 时间
 * @property {boolean} hasKeys            明文标记：里面有没有 API key。只用于提示（恢复时的密码框上说一句），不泄露内容
 * @property {{name: 'PBKDF2', hash: 'SHA-256', iterations: number, salt: string}} kdf
 *           iterations 导出时固定 600000；解密时只接受 100000～2000000 的整数（防止恶意文件写个天文数字把浏览器卡死）。salt 是 16 字节的 base64
 * @property {{name: 'AES-GCM', iv: string}} cipher   iv 是 12 字节的 base64。每次导出都重新生成 salt 和 iv
 * @property {string} data                AES-256-GCM 密文（含 128 位认证标签）的 base64
 *
 * 附加认证数据（AAD）：JSON.stringify([format, version, exportedAt, hasKeys, kdf.name, kdf.hash, kdf.iterations, kdf.salt, cipher.name, cipher.iv]) 的 UTF-8，
 *   所以改动头部任何一个字段都会解密失败。密码先做 Unicode NFC 规范化再派生密钥。
 * 密码错和文件被改动在 AES-GCM 下无法区分，统一提示「密码不对，或文件已损坏」。
 * 算法名 / 哈希名不认识、迭代次数不在范围内、盐 / IV 长度不对 → 不尝试解密，直接拒绝。version 更新 → 拒绝并说明。
 * crypto.subtle 不可用（非安全上下文）→ 看得懂的中文提示；含 key 的备份这时不能导出。
 */

/**
 * @callback PlanBackupImport   src/backup.js，纯函数
 * @param {BackupFile} backup
 * @param {{cards: CardRecord[], chats: ChatRecord[], presets: PresetRecord[], global?: GlobalRecord|null}} existing   存储里已有的全部记录。
 *          global：存储里的 'global'（内容取并集的本机一边）；null / 不传 = 本机没有全局记录（空浏览器：内容按备份原样）
 * @param {{newId: () => string, now: Date, fresh?: boolean, applySettings?: boolean}} deps
 *          fresh：空浏览器（内容和三样设置按备份、当前选择用默认值）；applySettings：已有数据时弹框答了「是」（只影响三样设置）
 * @returns {{cards: CardRecord[], chats: ChatRecord[], presets: PresetRecord[], indexes: Object[],
 *            merges: {cardId: string, chats: ChatRecord[]}[], global: GlobalRecord|null, settingsApplied: string[],
 *            target: {cardId: string, chatId: string|null}|null, summary: Object}}
 *          merges：并进已有卡的存档（目录在写入事务里现读、补条目）；target：备份里最近使用的卡和它停留的存档（导入后的 id）；
 *          global：要写的新 global（null = 不用写）；summary 里每类内容各有 xxxAdded / xxxDup 两个数（见 backup.js planBackupImport）
 */

// ───────────────────────────── 整体备份的 zip 形态：带音乐和书（2026-11-30；纯逻辑 src/media-backup.js，读写 src/ui/media-backup.js，流程 src/ui/backup.js） ─────────────────────────────
//
// 备份文件从此有两种样子：
//   · 没有音乐也没有书，或导出框里「带上音乐（N 首，约 X MB）」「带上书（N 本，约 X MB）」都没勾：上面那个 BackupFile / EncryptedBackupFile 单文件，逐字节和以前一样。
//   · 勾了任何一个（两个勾默认都勾着、可以取消；没有音乐 / 书时不显示对应那项）：一个 .zip，文件名 = 单文件的名字把 .json 换成 .zip（含 key 时的警示词照留）。
// zip 里（路径都是固定写法；恢复时清单里写别的路径一律不认，见 media-backup.js PATH_RULES）：
//   smalltalk-media.json       MediaMarker {format: 'smalltalk-media-backup', version: 1, exportedAt, backup: 普通备份的文件名, music: boolean, books: boolean}
//                              恢复入口靠它认出「这是我们的 zip」；酒馆的整体备份 zip 没有它（反过来，酒馆互通的导入看到它会说「请用从备份恢复」）
//   <普通备份的文件名>.json    和单文件形态【逐字节相同】的那一份（含 key 就是加密容器；所有卡、聊天、设置、接口和 key 都只在这里面）
//   music/music.json           MusicManifest（见下）
//   music/NNNN.<ext>           音频原样，stored（不压缩）、不加密。NNNN = 4 位以上序号；ext 按 MIME 定（mp3 / m4a / ogg / flac / wav / weba / aac / opus，不认识的 bin），不用歌名
//   music/art/NNNN.jpg|png…    封面（有才有）
//   music/lrc/NNNN.lrc         歌词原文 UTF-8（有才有）
//   books/books.json           {v: 1, books: [{n, file: 'books/NNNN.json'}]}
//   books/NNNN.json            BookFile {v: 1, title, segs, toc, added, readAt, pct, pos?, highlights?}：存切好的段（不是原文），往返坐标不会错位
// 对话框里写明：带了这两样时导出的是 zip，音乐和书在里面不加密。
//
// @typedef {{n: number, file: string, title: string, artist: string, album: string, dur: number, type: string, addedAt: number, cover?: string, lyric?: string}} MusicManifestTrack
// @typedef {{name: string, default?: true, tracks: number[]}} MusicManifestList      默认歌单 default: true（名字照写 'default'）；tracks 是上面的 n，顺序就是歌单顺序
// @typedef {{v: 1, tracks: MusicManifestTrack[], lists: MusicManifestList[]}} MusicManifest
//   musicstate（当前听哪首）是当前选择，不进 zip。
//
// 写 zip 的内存（zip.js buildZip 的 blob 条目）：音频是 IndexedDB 给的 Blob 句柄，直接当一段放进 new Blob([...])，CRC32 每 4 MB 读一块累加；
//   内存里只有各文件的头、中央目录、清单、书的 JSON 和当前那 4 MB。读 zip 同理：openZip 只读末尾的目录，音频用 blob.slice() 切出来直接存进 IndexedDB。
//   不支持 ZIP64：整个 zip 超过 4 GB 时导出失败并提示取消勾选音乐。
// key：不加密的部分（清单、歌词、书）里再搜一遍 key（≥ 8 个字符的原样和 JSON 转义形式），搜到就不下载；zip 里除那份普通备份之外的东西恢复时只会写成
//   音乐 / 书的那几种键（新 id），不会带进 key、接口配置、设置。
//
// 恢复（入口按文件头认：PK\3\4 = zip，否则按 JSON；不看扩展名）：
//   1. openMediaZip：认标记文件 → 读出那份普通备份 → 照单文件的流程走（问密码、问「是否应用设置」、一个事务写入、读回校验、撤销）。任何一步取消 / 失败 = 音乐和书也不并。
//      为什么先普通那份：所有要问用户的都在它那里，「取消 = 什么都不写」才成立；要是先并音乐，在密码框点取消时歌已经进来了。
//   2. 它成功之后，在「正在并入音乐和书…」的遮罩下（显示第 i / N 首）：
//      音乐：清单清洗 → 每首先做便宜检查（文件在不在、≤ 40 MB、文件头像音频、指纹）→ 计划（planMusicMerge）→ 一个事务建歌单、把「本机已有的那首」并进备份里的歌单 →
//            每首新歌：读一遍校验 CRC、读封面 / 歌词 → 一首一个事务（索引条目 + 音频 + 封面 + 歌词 + 歌单关系）。
//      书：每本读 JSON、清洗（cleanBookFile）→ 同一本：一个事务并划线、补进度；新的：一个事务写正文 + 划线 + 书架条目。
//      一首 / 一本坏了（路径不对、不是音频、CRC 不对、JSON 坏了、书架满了）只跳过它并记原因；存储空间满了就停下，说清已经进来多少、后面的没进来。
//      中途关页面：已经提交的每一首 / 每一本都是完整的，正在写的那个整个作废。再恢复一遍能补齐（已经进来的按指纹跳过）。
//   3. 结果并进同一条提示：「音乐：并入 N 首、跳过 M 首重复的、新建 K 个歌单、失败 J 首（原因）；书：……」。
// 判重 / 并集（内容类：本机已有的不删不改）：
//   歌 = 「字节数 + 开头 1 MB 和结尾 1 MB 的 SHA-256」（不到 2 MB 的是整个文件；crypto.subtle 不能分块累加，几百 MB 不能全读进来，所以折中；
//        非安全上下文没有 subtle 时退回 CRC32）。重复的不再存，但它在备份里所在的歌单关系并进来。
//   歌单 = 按名字（去首尾空白）合并：同名的取歌的并集，本机原有的歌和顺序在前，备份里新增的按备份顺序接在后面（insertInOrder，不管一首首并进来的先后）；
//        备份的默认歌单并进本机的默认歌单；本机没有同名的就新建（排在已有歌单后面）。默认歌单的规矩（id 'default'、名字固定、永远在最前、每首歌至少在一个歌单里）不变。
//   书 = 书名 + 段的 SHA-256（切法也算：切法不同坐标就不同）。重复的不再存；划线取并集（highlight.js mergeHighlights：位置相同 = 同一条，本机那条不动，只给没备注的补上备注）；
//        读到哪：本机读过就保留本机的，本机没读过才用备份里的。
// 空浏览器判定（backup.js isEmptyForRestore 的 media）：有 music:* 或 book:* 的键就不是空浏览器（只有歌 / 书也是用户的内容）。
//
// ───────────────────────────── 备份文件的压缩（2026-12-02；src/backup-gzip.js，加密在 src/backup-crypto.js，流程 src/ui/backup.js） ─────────────────────────────
//
// 用浏览器自带的 CompressionStream / DecompressionStream('gzip')；不支持的浏览器（很旧的）导出时退回不压缩（和以前逐字节一样）。
// 三种样子（导出）：
//   · 明文单文件：备份 JSON 整个 gzip，文件名 smalltalk-备份-YYYYMMDD-HHMM.json.gz（压完不再是可读文本；任何解压工具解开就是原来的 .json）。
//     下载前：自检（exportSelfCheck）对压缩前的原文做；压好的字节当场再解一遍，必须和原文一字不差才下载（backup-gzip.js gzipVerified）。
//   · 加密单文件：先 gzip 再加密（密文不可压）。外面仍是 EncryptedBackupFile 那个 JSON 容器，区别只在 version：
//       version 1 = 加密的是 JSON 的 UTF-8（以前的文件 / 不支持压缩的浏览器），version 2 = 加密的是 JSON 的 UTF-8 再 gzip。
//       version 在 AAD 里（改了就解不开）；头部字段一个没加。文件名、警示词照旧（.json，含 key 时「含APIkey-谨慎传播」）。旧版本页面读到 version 2 = 「更新版本导出的」，不会乱解。
//   · zip 形态（带音乐 / 书）：里面那份普通备份照旧叫 .json——明文的【不另外 gzip】，zip 自己对它用 deflate（zip.js buildZip 对文字条目先试 deflate），不双重压缩；
//       加密的就是 version 2 的容器。音频照旧 stored、不加密。
// 恢复（入口只看文件头，不看扩展名）：PK\3\4 = zip；1F 8B 08 = gzip（流式解压成文字）；否则当 JSON 文字。之后一律 parseBackup → （加密的）问密码 → 解密
//   （version 2 在 decryptBackup 里解压）→ 再 parseBackup → 原来的恢复事务，一步都不绕。
// 兼容矩阵（恢复）：旧的明文 .json、旧的加密 .json（version 1）、旧的 zip、新的 .json.gz、新的加密 .json（version 2）、新的 zip、用户自己解开的 .json.gz（= 明文 .json）全部能恢复。
//   反过来，旧版本的页面：.json.gz 读不了（说「不是 JSON」），version 2 的加密文件说「更新版本导出的」，zip 里明文那份照样能读。
// 防解压炸弹：解压是流式的，边解边数字节，超过 MAX_UNPACKED_BYTES（200 MiB）立刻取消并拒绝（不会先整个解出来再判断）；
//   被截断 / 改坏的 gzip（尾部有 CRC32 和长度）、解出来不是 UTF-8 → 明白的中文错误（GzipError），什么都不写、本机内容不动。
//   上限取 200 MiB（复核后从 500 MiB 降下来：解到 500 MB 时进程内存约 680 MB，手机上可能先撑崩标签页）：正常备份远到不了；再大 JSON.parse 也会把手机撑爆。
// 导出时用同样的上限核对（2026-12-31）：恢复不了的文件不许报「备份成功」。写文件之前量明文的 UTF-8 大小，超了抛 GzipError('too-big-to-restore')，
//   什么都不下载 / 不写 / 不分享、不记「备份过了」，提示里说多大、上限多少、怎么办（ui/backup.js tooBigAdvice）。恢复的上限和校验一点没放宽。各出口的上限：
//   · 明文 .json.gz（一键、完整、「发送到…」、备份文件夹、镜像的每日整包）和加密 version 2（单独的 / 放在 zip 里的都是）：200 MiB（MAX_UNPACKED_BYTES）；
//   · zip 里明文那份：1024 MiB（ui/media-backup.js MAX_ZIP_INNER_BYTES，恢复时 openMediaZip 读它的上限）；
//   · 不支持压缩的旧浏览器写的明文 .json 和加密 version 1：恢复时不解压，没有这个上限，不拦。
//   镜像的每日整包超了：不写那一份（旧的留着）、不算镜像失败，散文件和加密的 key 照写，状态行说一句；隔一天、又有改动时再试。
// 酒馆互通的 zip 导入导出（src/tavern-*.js）不受影响。
//
// ───────────────────────────── 一键备份、提醒备份（2026-12-02；纯逻辑 src/backup-remind.js，读写 / 横幅 src/ui/backup-remind.js，流程 src/ui/backup.js） ─────────────────────────────
//
// 【2026-12-09 改】一键备份不再按记录走：固定「不加密、不带 key、不带音乐和书、带表情和聊天图片」，从不弹框（「备份」页那行说明「无加密备份，除 key、音乐、书籍」）；
//   下面「按记录走 / 密码小框 / 第一次用」这几条现在只对「发送到…」成立；完整备份照旧记下选择（给「发送到…」用）。
// 一键备份（手机 Settings →「备份」页「一键备份」「完整备份」；提醒条上的「现在备份」也是它）：
//   · 记住上次【完整备份】时的选择：localStorage 'smalltalk.backupPrefs' = {v: 1, keys, encrypt, music, books, stickers}（这台设备的偏好，
//     不进备份，data-inventory.js LOCAL_STORAGE_PREFS 登记）。【绝不记密码】，任何形式都不存；encrypt 只记「上次设了密码」。
//     完整对话框里没出现的勾（没有 key / 音乐 / 书 / 表情图时不显示）沿用上一次的记录（prefsAfterFull）。
//     完整对话框新加一个勾「带上 API key（必须设密码加密）」：有 key 才出现、默认勾着（和以前一样）；取消 = 这次不带 key，密码可以留空。
//   · 按记录走（quickPlan）：上次不带 key、没设密码 → 不弹框，直接生成并下载，只出一条完成提示（文件名、大小）。
//     上次带 key（这次也有 key）或设过密码 → 弹一个只有两个密码框的小对话框（两遍一致；带 key 时至少 8 位），其它选项沿用上次；
//     次要按钮「这次不带 key，直接备份」（带 key 时）/「这次不加密，直接备份」（只是设过密码时）= 去掉 key、不加密、直接下载，只管这一次、不改记录。
//   · 第一次用（没有记录）：按「不带 key、不带音乐和书、带图片表情、不设密码」，提示里说「带 key / 音乐 / 书请用完整备份」；成功后把这个默认记下来。
//   · 这次不带 key 时：接口和图片搜索接口里的 apiKey 去掉（名字、地址、模型名单照带），但下载前照样拿所有 key 在要下载的文本里搜一遍。
//   · 安全规则一条不变：导出的文件里永远没有明文 key；带 key 必须加密；预设清洗和导出自检照旧；文件名规则照旧。
//
// 提醒备份：
//   · localStorage 'smalltalk.backupState' = {v: 1, at?, sig?, firstAt?, snoozeUntil?}（毫秒时间戳；sig 是数据指纹，一串摘要，不是数据）。
//     一键和完整备份成功下载后都更新 at（读快照之前那一刻）和 sig，并清掉 snoozeUntil。
//   · 数据指纹（ui/backup-remind.js dataFingerprint → backup-remind.js fingerprintOf）：全部键名 + 每张卡的存档目录 index:*（条数 / 修改时间 / 划线数）
//     + global 去掉当前选择（globalForBackup）+ 预设 + 'phone' / 'phoneindex' / 'phonemoments' / 'phonecal' / 'musicindex' / 'bookindex'。
//     不读卡记录（带头像可能很大）：只改了卡、没聊天的那一下看不出来，下次聊天时目录会变。
//   · 页面启动就绪后判断一次（app.js），全部满足才出（shouldRemind，「现在」由调用方传入；浏览器测试可设 globalThis.__smalltalkTestNow）：
//       有卡或存档；浏览器没答应长期保留本站数据（navigator.storage.persisted() 不是 true，用户定的；不支持 / 被拒照常提醒）；
//       不在「过几天再说」期限内；距上次备份超过 REMIND_DAYS = 7 天（从没备份过 = 从第一次看到有内容那天 firstAt 起算；第一次看到时只记下 firstAt、不提醒）；
//       这期间数据有变化（备份过：指纹和记下的不同；从没备份过：有内容就算）。
//     只读标签页、停止保存时不出；正在恢复 / 正在生成（RP 或手机）时过 1 分钟再看（最多 10 次）。
//   · 样子：手机锁屏（时间 / 日期下面）和桌面（图标格子上面）各一条小横幅，在文档流里，挡不到时间和指纹；颜色用主题变量。
//     「已经 N 天没备份了」+「现在备份」（= 一键备份；成功后横幅消失）+「过几天再说」（SNOOZE_DAYS = 3 天内不再提醒）。不用原生弹框、不挡操作。
//     首次指引弹窗（first-run-guide.js 的 .fr-guide）开着时横幅藏着，关了再露出来。
//
// ───────────────────────────── 备份的去处：固定文件夹、系统分享（2026-12-02；纯逻辑 src/backup-dest.js，读写 / 界面 src/ui/backup-dest.js，流程 src/ui/backup.js） ─────────────────────────────
//
// 为什么：手机上找下载的文件很难。只做本机的两条路，文件不经过任何我们的服务器；备份的内容、加密、压缩、zip、自检一点不变，只改「放到哪」。
// 固定文件名（两条路都用）：下载时的名字去掉日期那一段（undatedName），警示词和扩展名不变——
//   smalltalk-备份.json.gz / smalltalk-备份-已加密.json / smalltalk-备份-含APIkey-谨慎传播.json / 同样三种 .zip。普通下载照旧带日期。
//
// A. 备份文件夹（File System Access API；有 showDirectoryPicker 才出现这一节，否则整节不显示——iPhone、Firefox、Via 这类系统 WebView 都没有）：
//   · 「备份」页（2026-12-09 版式：每行左说明、右按钮，ui/backup.js backupRow）里「自动散装备份所有」那一行：没连 →「选择备份文件夹」；
//     连了 → 小字「备份存到：「名字」」+「从备份文件夹恢复」「换一个」「断开」（断开只忘掉句柄、镜像跟着关，文件不动）。选了文件夹就开镜像（见「镜像文件夹」）。
//   · 句柄（FileSystemDirectoryHandle）结构化克隆存在单独的小库 IndexedDB 'smalltalk-backupdest' / kv / 'dir'（不放主库：主库有写入闸门、
//     提醒备份的指纹含主库全部键名）。属于当前选择：不进备份、恢复时不动；「清空所有数据」时删掉（data-inventory.js STORE_KEYS.backupDir）。
//   · 连着时：一键备份（含提醒条上的「现在备份」）写进文件夹；完整备份的对话框里多一个默认勾着的「存到备份文件夹「名字」」，取消 = 这次照常下载。「发送到…」不写文件夹。
//   · 权限：每次写之前 queryPermission({mode: 'readwrite'})，不是 granted 就 requestPermission——要在用户点击的激活有效期里，
//     所以一键备份在点击一开始先要、对话框流程在确认那一下先要（之后才加密 / 压缩），写的时候再查一次。
//   · 写（writeToDir）：同名文件在 → 先 handle.move() 改名成「<名字>-上一份<扩展名>」（更早的上一份先删掉；move 不可用就跳过，不整份复制）→
//     getFileHandle(create) + createWritable()，Blob 用 stream().pipeTo() 流式写。createWritable 写的是临时文件，close 时才原子替换：写到一半失败不会弄坏目标文件。
//     （改名在写之前：写失败时固定名字那份暂时没有，但它就在「上一份」里，下次成功备份照常补上。）
//   · 被拒 / 文件夹没了 / 写失败 → 提示原因（destErrorText，不带 key / 密码）并【退回普通下载】（带日期的名字），算备份成功（更新 backupState）。
//   · 成功：提示「已存到 <文件夹名>/<文件名>（大小）」，照旧更新 smalltalk.backupState、smalltalk.backupPrefs（完整备份才记选择，规则不变）。
//   · 没连文件夹时那一行也有「从文件夹恢复」（2026-12-11）：showDirectoryPicker({mode: 'read'}) 临时选一个文件夹，【不保存句柄、不开镜像、不写任何东西】，
//     接着走下面同一个列表和恢复流程（ui/backup-dest.js pickDirForRestore → restoreFromDir(句柄)）。测试钩子 pickRead（没有就用 pick）。
//   · 从备份文件夹恢复：要读权限（没有就问）→ 列出名字以 smalltalk-备份 开头的 .json / .json.gz / .zip（带日期的下载文件、上一份都算；recognizeBackupName），
//     新的在前，每行名字、修改时间、大小 → 选一个 → getFile() 得到的 File 交给 importBackupFile（现有恢复流程一步不改）。只读标签页按钮是灰的（恢复照旧不行），备份照常可以。
//
// B. 系统分享面板（「发送到…」）：navigator.share 存在且 canShare({files: [一个小的 smalltalk-备份.json]}) 为真才出现（「适用于 Safari、Firefox、Via 的备份」那一行）。
//   · 选项和密码流程按上次完整备份的记录（quickPlan；runExport('share')），生成好后不下载，弹「备份准备好了」框：点「发送」时（这次点击里）navigator.share({files: [固定文件名的 File]})。
//     生成（加密、压缩）是异步的，等做完原来那次点击的激活多半过期了，所以要再点一下。
//   · 发送前对【实际那个文件】再 canShare 一次：为假 → 不弹框，直接下载（带日期的名字）并说明。
//   · share 成功 → 'done'，记备份时间；分享面板里取消（AbortError）→ 框还在、说「没有发送」，再点或取消；框里取消 / Esc → 'cancelled'，不记备份时间、不下载；
//     别的错误 → 框里说原因，「改为下载」= 下载并记备份时间。
//
// 测试钩子：globalThis.__smalltalkTestDest = {pick?, permission?, failWrite?}（见 ui/backup-dest.js 文件头）；浏览器测试用 OPFS 的子目录当文件夹，
//   用假的 navigator.share / canShare 测分享（browser-tests/backup-dest-ui.mjs）。
//
// ───────────────────────────── 镜像文件夹（2026-12-08；纯逻辑 src/mirror.js，写 / 对账 / 恢复 / 界面 src/ui/mirror.js，挂在「备份文件夹」那一节里） ─────────────────────────────
//
// 是什么：界面上叫「自动散装备份」。【2026-12-09 起没有开关】：选了「备份文件夹」就开启（选完接着问子文件夹名 / 可「接着用」），关掉靠「断开」；
//   那个问名字的框点了取消、或老用户连着文件夹但从没开过 → 状态行里一个「开启自动备份」按钮（data-fk mirror-on），启动时不弹框。
//   用户把文件夹指到网盘客户端的同步目录里，SmallTalk 把数据按类别拆成一个个文件写进去，改了哪个只重写哪个，网盘客户端自己同步变了的小文件。我们不接任何网盘接口。
// 规则：
//   · 单向：页面 → 文件夹。文件夹里的东西变了不读回来；取回只靠「从备份文件夹恢复」里选镜像（走 importBackupFile，内容取并集）。
//   · 每台设备 / 每个浏览器一个子文件夹（开启时起名，默认「SmallTalk 镜像（<浏览器> <4 位码>）」；子文件夹里的 .smalltalk-mirror.json 记着 device = 本机的随机标识）。
//     开启时用户选的文件夹里已经有镜像子文件夹、又不是本机的：问「接着用」还是新建。接着用别人的：【交接完成之前不挪任何文件进「已删除」】
//     （清单里本机没有的条目只是从清单里去掉、文件留着）。交接的标志就是清单里的 device：只要它 ≠ 本机，不管哪条路进来的写入（启动、失败重试、攒着的改动）
//     都改成一次不删文件的全量对账；这次全量对账一个文件都没失败，才把清单的 device 改成本机（中途失败 / 刷新都还按「不删」来）。
//   · 绝不直接盖掉不认识的文件：要写的路径上已经有文件、又不是这个条目清单里原来的路径时，JSON 文件看信封里的 key 是不是同一个存储键
//     （二进制文件名里就是 id，路径一样即同一条），不是就先挪进「已删除」再写。
//   · 单个文件写失败不中止整批：失败的那些键留着下次再写，其余照写，最后算一次失败（退避 / 暂停照旧）；取消、权限没了才整批停。
//   · 明文、绝不含 key：接口 / 图片搜索接口只写名字、地址、模型名单（apiKey 去掉）；预设过 sanitizePreset；每个要写的文字文件写之前
//     拿本机所有 key（≥ 8 个字符的）搜一遍原样和 JSON 转义后的形式，搜到就不写这个文件（报错，不说值）。每日整包同样不含 key、不加密。
//   · 只有持有写入权的标签页写；只读 / 停止保存 / 正在恢复 / 正在生成（RP 或手机）时不写，攒着。「清空所有数据」先把镜像断开（同步置位，之后的删除通知一律不管），
//     文件夹里的东西一个不动；之后要用户重新开启。
//   · 镜像的任何失败都不影响正常保存：store.js 只在写事务提交之后用 queueMicrotask 发一个「这些键变了」的通知（setOnStoreChanged，监听方抛错被吞掉），
//     镜像自己防抖、自己读存储、自己写文件。
// 目录结构（<子文件夹>/ 下；文件名过 card-export.js safeFileName，名字截到 60 个字符且 ≤ 180 字节（不切半个字），撞名（不分大小写）加「 (2)」并由清单记住，稳定；
//   万一还是过不了路径检查 safeRel，文件名换成 id-<条目 id 的摘要>，不跳过）：
//   角色卡/<卡名>.json（卡记录，不含头像）  角色卡/头像/<卡 id>.<扩展名>  角色卡/<卡名>（变量）.json（cardvars）
//   聊天记录/<卡名>/<存档名>.json（存档记录原样：消息、记忆摘要、划线、作者注释、memoryRaw、personaId……）
//   预设/<名字>.json   世界书/<书名>.json   人设/人设.json   全局正则/全局正则.json
//   其它/便签.json  其它/全局设置和变量.json（global 去掉当前选择后剩下的：记忆设置、上下文上限、世界书扫描、全局变量……）
//   其它/接口列表（不含 key）.json  其它/图片搜索接口（不含 key）.json
//   手机/手机设置.json（'phone' 记录去掉 presets / modelRef / lastPresetId / auto / autoUsage）  手机/聊天预设/<名字>.json  手机/会话/<会话名>.json（去掉 handledUntil）
//   手机/朋友圈.json（只有 posts）  手机/日历.json  图片/<图 id>[_<宽>x<高>].<扩展名>（phoneimg，data URL 解成原图）
//   音乐/曲库.json  音乐/<歌 id>.<扩展名>  音乐/封面/<歌 id>.<扩展名>  音乐/歌词/<歌 id>.lrc   书/书架.json  书/正文/<书 id>.json  书/划线/<书 id>.json
//   整体备份/SmallTalk 整体备份.json.gz（+「-上一份」）   已删除/<YYYY-MM-DD>/<原来的相对路径>   镜像说明.txt   .smalltalk-mirror.json（清单）
//   .nomedia（设备子文件夹根上的空文件，让安卓相册不收录里面的图；不是数据，不进清单、恢复时跳过、写失败静默忽略；开启和每次全量对账时补）。
//   全量对账（启动 / 「现在对账一遍」）会 verify：每个目录列一次文件名，清单里有、磁盘上没有的（如在相册里被删）按存储里的数据重写。
//   JSON 文件都是一个信封 {format: 'smalltalk-mirror-item', v: 1, key: 存储键, part?, order?, data}：恢复时不靠清单、靠扫目录（已删除 / 整体备份除外）认信封和二进制文件的名字。
//   Prepreset/暂存.json（2026-12-30，存储键 predraft：唯一一种不进整体备份、只进镜像的；见末尾「补记：Prepreset」）
//   不进镜像（和整体备份一致）：meta、writer、index:*、phoneindex、musicstate、ideasCache、旧版本的 state / state.v1.bak*、localStorage 偏好、本机状态。
//   （2026-12-22 删掉 Ideas 后，global.ideasMine 也不进了：以前写的「其它/Ideas 私人条目.json」下次写 global 时按通常规矩挪进「已删除」；旧镜像拼回时丢掉它）
// 清单 .smalltalk-mirror.json = {format: 'smalltalk-mirror', v: 1, device, name, items: {条目 id: {key, path, want, fp, at, card?}}, at}：
//   条目 id = 存储键（一个键拆成几个文件时加 #部分）；want = 按现在的名字算出的理想路径（变了 = 改名：写新路径、旧路径的文件挪进「已删除」，不留两份）；
//   fp = 内容指纹（文字：长度 + FNV-1a；图：长度 + 抽样摘要；音频 Blob：大小 + 类型）。只动清单里登记过的文件，用户文件夹里别的东西一概不碰。
// 什么时候写：键变了 → 攒进待写集合 → 静止 8 秒（或最早那次变化起满 60 秒）写一批；生成中推后。页面隐藏 / pagehide 时尽量写完；
//   启动时、开启时、点「现在对账一遍」= 对账：所有进镜像的键 ∪ 清单里的键全部当成待写，指纹一样的跳过、不存在的挪进「已删除」（对账读存储出错时不挪）。
//   首次开启的全量写有进度、能取消（取消 = 关掉镜像，已写的留着），每写一个让出一次主线程，音频 Blob 流式写。
// 删除：文件挪进 已删除/<日期>/<原路径>（复制 + 删原文件；目标已有同名加序号）。
// 每日整包：距上次整包 ≥ 24 小时且这期间有过改动才写；buildBackup + 接口（去 key）+ 图片搜索接口（去 key），过 exportSelfCheck，gzip，覆盖写并留「-上一份」。
//   带表情和聊天图片（它们本来就在普通备份 JSON 里），不带音乐 / 书（它们在镜像的 音乐/、书/ 里）。
// 权限：启动时只 queryPermission，不是 granted 就不弹窗、状态写「暂停了：点一下继续」，用户点了再 requestPermission 然后对账。
//   写失败：退避（30 秒起翻倍，最长 10 分钟）重试，连续 5 次失败就暂停等用户点。
// 从镜像恢复：「从备份文件夹恢复」的列表里多出镜像子文件夹；选了 → 扫目录、读信封 → 拼回存储键值 → buildBackup（+ 接口 / 图片搜索接口，不含 key）→
//   交给 importBackupFile（空浏览器判断、设置问话、事务、读回校验、撤销都是现成的）；音乐和书拼成一个「虚拟 zip」交给 importMedia。
//   读坏的文件跳过并写进摘要；摘要里提醒接口的 key 要重新填。散文件读不出一份像样的备份时退回子文件夹里的每日整包。
// 本机状态（当前选择，不进备份、不进镜像自身）：小库 'smalltalk-backupdest' 的键 'mirror' = {device, on?, sub?, lastOkAt?, lastBundleAt?, bundleTooBig?: true（上次的整包太大没写）, dirty?}（data-inventory.js STORE_KEYS.mirrorState）。
//   断开 / 换文件夹 = 只留 device；「清空所有数据」= 整条删。
// 加密的接口和 key（2026-12-11，【只有网页版】；本地版的 key 在服务端、页面拿不到，这一块不显示不写）：
//   · 镜像开着时状态那块多一行：没设 →「接口和 key 没有备份」+「设置密码」；设了 →「接口和 key 已加密备份」+「改密码」「不再备份 key」。
//     密码框是页内弹框（两个 type="password"，至少 8 位、两遍一样）。
//   · 设密码：密码 + 随机 16 字节盐 → PBKDF2-SHA-256 600000 次（和完整备份同参数）→ AES-GCM 256 的 CryptoKey，extractable: false、usages 只有 encrypt。
//     注意这【不等于】拿到它只能加密：AES-GCM 有 encrypt 权限又能自选 IV 就能还原密钥流，拿到这条记录的同源代码（本页面、直通模式的卡）能解开它写过的所有文件版本
//     （含网盘历史版本）；这些代码本来就读得到当前明文 key，多暴露的只是旧版本里已删掉的 key。拿不到密码，也解不开完整备份导出的加密文件（盐不同）。
//     本机只存 {key, salt, iterations}（小库 'smalltalk-backupdest' 的键 'mirrorkeys'，data-inventory.js STORE_KEYS.mirrorKeys），【不存密码】。
//     读回来不是这样一把钥匙（backup-crypto.js backupKeyProblem）就当没设。
//   · 文件：设备子文件夹根上固定名字的「接口和key（加密）.json」（mirror.js KEYS_NAME，保留路径：不进清单、对账不碰、恢复扫散文件时跳过）。
//     内容 = EncryptedBackupFile（同「备份文件」那一节，version 1 / 2，backup-crypto.js encryptBackupWithKey：每次新的随机 IV，kdf.salt = 推导钥匙时的那个盐），
//     解出来是一份普通备份对象 {format: 'smalltalk-backup', version: 1, exportedAt, cards: [], endpoints?（带 apiKey）, imgSearch?（带 apiKey）, selection?}
//     （mirror.js keysBackupObject）。所以现成的 decryptBackup(文件, 密码) 就能解开；拿到别处走「从备份恢复」也行（只恢复接口）。
//   · 什么时候写：镜像每轮（runNow，在散文件、每日整包之后）比一次——要加密的内容用一把本次页面会话随机生成、不可导出的 HMAC 钥匙算摘要，只存在内存；
//     和上次写的不同、或文件不在了才写；设 / 改密码时清空摘要并马上跑一轮。刷新后第一轮总会重写一次。写之前过 exportSelfCheck（加密容器、头部搜不到 key）。
//     写失败按镜像的失败处理（退避 / 暂停），不影响别的文件。每日整包和别的镜像文件照旧不含 key。
//   · 「不再备份 key」：删本机钥匙 + 直接删掉文件夹里的那个文件（不挪进「已删除」）；删不掉就提示文件还在。断开 / 换文件夹时钥匙留着；「清空所有数据」时删钥匙（文件夹不动）。
//   · 恢复：从镜像恢复（restoreFromMirror，含没连文件夹时临时选的文件夹）时子文件夹里有这个文件 → importBackupFile 主体恢复完后问一次密码（「跳过」= 不带 key）；
//     密码对了，用解出来的 endpoints / imgSearch / selection 代替主体里不带 key 的那份，走现成的 importEndpoints / importImgSearchFromBackup / applyBackupSelection。
//     密码错留在框里重输（WRONG_PASSWORD）。
// 提醒备份：镜像开着且 7 天内成功写过 → 不出「已经 N 天没备份了」。
// 测试钩子：globalThis.__smalltalkTestMirror = {quietMs?, maxMs?, dayMs?, now?: () => number, failWrite?: string}；ui/mirror.js mirrorDebug() 给出状态和写过的文件。
//
// ───────────────────────────── 和酒馆整体互通（手机 Settings；src/tavern-convert.js、src/ui/tavern-ui.js） ─────────────────────────────
//
// 导入酒馆的整体备份 zip（酒馆「备份」打出的整个用户目录）：
//   zip.js openZip → tavern-backup.js classifyTavernEntries（分类）→ tavern-convert.js analyzeTavernZip（预览用的摘要，只读 settings.json）
//   → 预览弹框勾选 {cards, chats, worlds, presets, personas, regex}（chats 依附于 cards）→ convertTavernZip（一个一个读、一个一个转换）
//   → 一份 BackupFile 形状的对象（见下）→ ui/backup.js importBackupObject（= 整体备份恢复的 doImport，以「不应用设置、不是空浏览器」走）。
//   预览框里有东西的类别都默认勾上（世界书以前默认不勾，因为那时额外世界书一律对所有聊天生效；现在按下面的规则导入，不会乱生效）。
//   世界书导入后开不开、对谁生效（tavern-convert.js applyWorldRules）：
//     名字在 settings.json 的 world_info_settings.world_info.globalSelect 里（全局选中）→ 启用、所有聊天（同时被卡绑定也一样：全局优先）；
//     否则被这次导入的卡用 data.extensions.world 指名绑定 → 启用、scope 'cards'、绑定这些卡（临时卡 id，恢复时经 cardIdMap 换成最终 id，
//       被判重跳过的卡指向本机已有的那张）；
//     都不是 → 关闭、所有聊天。
//     卡自带的内嵌书（Card.worldDisabled）：卡指名绑定的书【文件在这次导入的世界书里】（zip 里有、用户勾了世界书、读成功了）→ 关掉卡自带的那份
//       （酒馆运行时用的是文件那本，内嵌的只是拷贝；书同时全局选中也一样，不然发两遍）；文件不在 → 内嵌书保持启用（它是唯一的一份）；
//       卡没绑定任何书 → 保持启用。卡和本机已有的相同而被判重跳过时，不改本机那张卡的开关（只新增、不改现有的），
//       planBackupImport 在 summary.worldKept 里记下这些卡，结果框提醒「可能重复」。
//       新建的卡：绑定的书和本机已有的一本相同而被判重（保留本机那本和它的开关），合并后没有任何一本书对这张卡生效 →
//       去掉它的 worldDisabled（内嵌书照旧生效），记进 summary.worldReenabled，结果框 / 提示条各说一句；本机那本的开关不改。
//       我们自己的整体备份恢复同样走这条（backup.js keepEmbeddedWorlds）；备份里本来就没有书对它生效的（用户自己关的）不动。
//     预览框只给得出全局启用的本数（不读卡），三类各几本、关掉了哪几张卡的自带世界书在结果框里列。
//   extractTavernSettings 多返回 globalWorlds（只是名字字符串的数组）。聊天绑定的世界书（chat_metadata.world_info）和 world_info.charLore 不处理。
//   所以去重、并集、一个写入事务、读回校验、失败撤销、拒绝条件都和整体备份恢复一样；转换期间什么都不写，取消 = 什么都没发生。
// 转出来的 BackupFile：
//   cards[]：每张卡 {card: CardRecord（id 是临时的 'tavern-card-N'，恢复时换新 id；card = card.js parseCard；PNG 卡的 avatar 是这张图的
//            'data:image/png;base64,…'，和拖文件导入时 FileReader 的结果逐字相同；JSON 卡 avatar 为 ''）, chats: ChatRecord[]}
//            同名（去扩展名）的 .png 和 .json 只取 .png。chats/<目录>/*.jsonl 挂到文件名去扩展名等于 <目录> 的卡上；
//            存档名 = 聊天文件名去扩展名；messages / variables / stHeader 来自 chatfile.js parseChatFile（swipes、不认识的字段原样保留）。
//            没有对应卡的聊天目录（孤儿）跳过。
//   presets[]：OpenAI Settings/<名>.json，preset = 原始 JSON（不切换当前预设）
//   global：只有内容字段——books（worlds/<名>.json → {name, entries: parseWorldbook(...), enabled?, scope?, cards?}，后三个按上面的规则）、
//           globalRegex、persona / personas / activePersonaId（settings.json 里的人设；只取名字、描述和备注 title）。没有任何设置字段；什么都没有时 global 为 null。
//   没有 endpoints。settings.json 只经 extractTavernSettings 取人设、全局正则的白名单字段和全局选中的世界书名字，任何密码 / key / 代理字段都进不来。
// 单个文件坏了（PNG 里没有卡数据、JSON 坏了、jsonl 一行都读不出）记一条 {what, reason}，不中断；jsonl 的坏行记为小问题照常导入。
// 上限（tavern-convert.js TAVERN_LIMITS，解压后的字节）：settings 32 MB、卡 32 MB、聊天 64 MB、世界书 16 MB、预设 8 MB；一次勾选合计 256 MB。
//
// 导出成酒馆的目录结构（zip）：勾选 {cards, chats, worlds, presets}（chats 依附于 cards）。
//   卡 = ui/export-st.js cardToFile（和「导出卡」相同：有头像 PNG、没有 JSON）；存档 = chatfile.js serializeChatFile（和单个存档导出相同，
//   外置记忆摘要照样写在消息的 extra.smalltalk 里）；额外世界书 = card-export.js serializeWorldbook；预设 = 原始 JSON。
//   tavern-backup.js buildTavernLayout 摆路径（卡按主体名去重，「艾拉.png」「艾拉.json」→「艾拉 (2).json」，聊天目录跟着卡走）→ zip.js buildZip。
//   不带：settings.json、API key、接口列表、人设、全局正则、便签、全局变量。文件名 SmallTalk导出-酒馆格式-YYYYMMDD.zip。只读标签页也能导出。

// ───────────────────────────── 模型接口 v2：接口列表（取代下面的 provider 一节） ─────────────────────────────
//
// 下面「模型接口（provider）」一节描述的是第一版：只有一个 OpenAI 接口 + 一个「当前用哪个」的开关。
// 这一节取代它：可以存【多个】接口（不同厂商），「用哪个模型」不再是服务端的全局开关，
// 而是由使用方在每次请求里指明（聊天和记忆压缩可以各用各的）。
// 第一版里关于安全的所有要求原样保留：key 只存服务端、任何响应 / 报错 / 日志都不出现 key、
// Host / Origin 校验、PUT/POST 必须 application/json、key 与接口地址的站点绑定、不跟随重定向。

/**
 * 一个接口（磁盘上的形状）。
 * @typedef {Object} Endpoint
 * @property {string} id            服务端生成（uuid）。'claude-code' 是保留 id，不会分配给用户建的接口
 * @property {string} name          给人看的名字，如「DeepSeek」「某某中转」；可重复
 * @property {'openai'} type        目前只有 OpenAI 兼容这一种；留着这个字段是为了以后加别的厂商
 * @property {string} baseUrl       形如 https://api.example.com/v1
 * @property {string} apiKey
 * @property {string[]} models      上次「获取模型列表」拿到的结果（缓存，可能为空；用户也可以手填模型名）
 * @property {string|null} modelsFetchedAt  ISO 时间
 * @property {Object<string, number>} [modelCtx]  （可选，2026-12-08）模型名 → 服务端【实际】开的上下文（token）。只在「获取模型列表」时顺带解析
 *   （openai-shared.js parseModelCtx：llama-server 的 meta.n_ctx / 路由模式 status.args 里的 --ctx-size，OpenRouter 的 context_length；
 *   理论上限 / 训练长度一律不认），不新增任何请求；这次没认出来就整个删掉。只留 models 里有的名字、值是 256..10000000 的整数；
 *   空 = 不写这个字段。不是秘密：随 PublicEndpoint 给页面、随接口进整体备份（恢复时和模型名单一起写回新建的接口）。
 *   用途：聊天 / 手机请求的上下文上限按它的 85% 封顶（openai-shared.js modelCtxCap，见 assemble.js resolveContextLimit）。
 */

/**
 * 服务端配置文件 v2（~/.smalltalk/config.json）。
 * @typedef {Object} ServerConfigV2
 * @property {2} version
 * @property {Endpoint[]} endpoints
 *
 * 从第一版迁移：旧文件形如 {provider, openai:{baseUrl, apiKey, model}}。
 *   若 openai.baseUrl 或 apiKey 非空 → 变成一个接口（name 取 baseUrl 的主机名，models = model 非空则 [model]）；
 *   否则 endpoints 为空。旧的 provider 开关丢弃。读到旧文件时在内存里转换，下次写入时落盘为 v2。
 */

/**
 * 浏览器能看到的接口：没有 apiKey，换成 hasKey。
 * @typedef {Object} PublicEndpoint
 * @property {string} id
 * @property {string} name
 * @property {'openai'|'claude-code'} type
 * @property {string} baseUrl                  claude-code 为 ''
 * @property {boolean} hasKey                  claude-code 恒为 false
 * @property {string[]} models                 claude-code 固定为 ['', 'fable', 'opus', 'sonnet', 'haiku']（'' = 跟随 Claude Code 的默认模型）
 * @property {string|null} modelsFetchedAt
 * @property {boolean} ready                   现在能不能用：openai = 地址和 key 都有；claude-code = 找到了可执行文件
 * @property {string} [detail]                 不 ready 时缺什么；claude-code 时是可执行文件路径
 * @property {Object<string, number>} [modelCtx] 同 Endpoint.modelCtx（有才带）
 */

/**
 * 「接口 + 模型」的引用，使用方（聊天、记忆压缩）各存一份。存在浏览器的全局设置里，不在服务端。
 * @typedef {Object} ModelRef
 * @property {string} endpoint   接口 id；'claude-code' 是内置的
 * @property {string} model      模型名；claude-code 下 '' 表示默认
 *
 * 全局状态里：
 *   state.chatModel       : ModelRef   默认 {endpoint: 'claude-code', model: ''}
 *   state.memory.modelRef : ModelRef   默认 {endpoint: 'claude-code', model: 'haiku'}
 * 旧字段的迁移（读到旧存档时一次性转换，之后不再使用旧字段）：
 *   state.model（Claude 别名）            → chatModel = {endpoint:'claude-code', model: state.model}
 *   state.memory.model / openaiModel     → memory.modelRef = {endpoint:'claude-code', model: memory.model ?? 'haiku'}
 * 引用指向的接口被删了 / 不 ready：不要悄悄换成别的，在选择器上标出来，发送时报错并指向「接口」页。
 * 聊天用的选择器（state.chatModel）在右侧面板「预设」页顶部（index.html #model-box 里的 #chat-model，shell.js renderTopbar 画）；
 *   手机 Settings 的「接口」页只管增删改接口和模型名单（以前每个模型旁的「用它聊天」2026-12-08 去掉了）。
 * 添加第一个接口时自动选上（2026-12-08，tab-provider.js autoPickAdded）：添加成功、且聊天这一路「还没选」（model-picker.js refVacant：
 *   网页版 = 指向内置 id 或已删的接口；本地版 = 指向已删的接口，或指向用不了的命令行通道；本地版里能用的 Claude Code / Codex 不算，
 *   分不清是默认值还是有意选的）→ chatModel = {endpoint: 新接口, model: 它名单里第一个（粘贴连接信息带的模型名），没有就 ''}。
 *   已经选了别的就不动；memory.modelRef 和手机的 modelRef 不碰（它们没设时本来就跟着 RP）。
 */

/**
 * HTTP 接口 v2（取代第一版的 /api/config PUT、/api/models，以及 /api/generate 里的 provider 字段）：
 *
 *   GET    /api/endpoints             → {endpoints: PublicEndpoint[]}   内置的 claude-code 永远排第一个
 *   POST   /api/endpoints             {name, baseUrl, apiKey?}  → PublicEndpoint（201）
 *   PUT    /api/endpoints/<id>        {name?, baseUrl?, apiKey?, models?, modelCtx?}  → PublicEndpoint（modelCtx 不合规的项悄悄丢；只留名单里的模型）
 *                                     apiKey：非空 = 设置；'' = 清除；不带 = 保持。
 *                                     baseUrl 换到另一个站点且没同时给新 key → 清掉旧 key（站点绑定）。
 *                                     models：允许用户手动维护列表（字符串数组，去重、限长、限数量）。
 *   DELETE /api/endpoints/<id>        → 204
 *   POST   /api/endpoints/<id>/models → 向该接口的 /models 查询，成功则写入缓存并返回 PublicEndpoint；
 *                                       失败返回 {error}（非 2xx），缓存不动。
 *   'claude-code' 这个 id 对 PUT / DELETE / models 返回 400（它是内置的，不可改）。不存在的 id → 404。
 *   接口数量上限 50。
 *
 *   POST /api/generate   请求体两种形状不变，把 provider 换成 endpoint：
 *        {messages, endpoint?, model?, params?}
 *        {system?, prompt, endpoint?, model?, params?}
 *        endpoint 省略 = 'claude-code'。model 省略：claude-code 用其默认；openai 类接口必须给 model，否则 400。
 *        endpoint 不存在 → 400，报错里说明去「接口」页检查。
 *        其余行为（流式、报错透传并抹 key、中断、直通转换、params 白名单）与第一版完全相同。
 *
 *   GET /api/health 保留（claude 可执行文件是否找到）。
 *
 * llm.js：
 *   generate(messages, {onDelta, signal, endpoint, model, params})
 *   complete(system, prompt, {onDelta, signal, endpoint, model, params})
 *   listEndpoints() → PublicEndpoint[]
 *   createEndpoint({name, baseUrl, apiKey?}) / updateEndpoint(id, patch) / deleteEndpoint(id) / fetchEndpointModels(id)
 *   samplerParamsFromPreset(preset)、serializeMessages、checkHealth 不变。
 *   第一版的 getConfig / setConfig / listModels 以及 options.provider 删除。
 */

// ───────────────────────────── 命令行类内置接口（claude-code、codex） ─────────────────────────────
//
// 只有本地服务版才有：服务端在本机启动一个官方命令行，走用户的订阅，不是按量付费的 API key。
//
//   id            type          名字          可执行文件（服务启动时找一次，只看文件在不在）                     模型
//   'claude-code' 'claude-code' Claude Code   SMALLTALK_CLAUDE → VS Code 的 Claude Code 扩展 → PATH 上的 claude   CLAUDE_MODELS（固定别名）
//   'codex'       'codex-cli'   Codex         SMALLTALK_CODEX → 原生安装器位置 → PATH（codex.cmd 去包里找 exe）    CODEX_MODELS + 可手填
//                                             → VS Code 的 ChatGPT 扩展自带的
//
// 两者共用的规则（常量在 src/openai-shared.js：CLAUDE_ID / CODEX_ID / BUILTIN_NAMES / isBuiltinId / CLI_TYPES）：
//   - 保留 id：不存盘；对 PUT / DELETE / models 返回 400（"<名字> 是内置接口……"）；用户建的接口 id 永远是 uuid，撞不上。
//   - GET /api/endpoints 的顺序：claude-code、codex、然后是用户的接口。ready = 找到了可执行文件；detail = 路径，或没找到时怎么装 / 怎么指定。
//     登录状态不在列接口时探测（要启动进程、慢），没登录时由生成请求报错说清楚。
//   - ModelRef.model 可以是 ''（= 跟随命令行自己的默认，不传模型参数），选择器不报「还没选模型」。
//   - 消息怎么喂：{messages} 一律用 serializeMessages 压平成 {system, prompt}（两边的文字一模一样）；{system?, prompt} 直通原样用。
//     prompt 走 stdin。工作目录是每次新建的空临时目录，结束后删除。stdout 按行解析，只转发正文（不转发推理 / 思维链），
//     还没写出正文就失败 → 非 2xx + {error}；已经开始写 → 只是结束。客户端断开 → kill 子进程。
//     以上在 server/cli-common.mjs 的 runCli；每个工具只提供参数、逐行解析、结束时的成败判断。
//   - 页面上：「接口」页各一行只读说明；「拼装」页可以看压平后的文本。
//
// 各自不同的：
//   claude-code：system 走 --system-prompt 命令行参数（所以直通模式的 system 限 4000 字）；--tools "" 等一组参数关掉全部工具；
//     stream-json 有逐字增量（text_delta）；没有首个事件超时。
//   codex：`codex exec --json … -`（参数逐个说明见 server/cli-codex.mjs 的 codexArgs）。system + 一段固定的「禁止调用工具」指示
//     写进临时目录里的文件，用 -c model_instructions_file= 交给它（实测会整段替换 Codex 内置的编程助手指令；system 不限长度）。
//     正文是整段到达的（item.completed 且 item.type = 'agent_message'），没有逐字增量。工具调用类条目不转发内容，只在服务端日志记类型。
//     首个事件超时和 OpenAI 那条路的首字节超时同一个设置（SMALLTALK_UPSTREAM_TIMEOUT_MS，默认 180 秒）。
//     子进程环境里去掉 OPENAI_API_KEY / CODEX_API_KEY 等（否则可能改走按量付费的 API）。模型名只许 [A-Za-z0-9._:/-]，以 --model=值 传入。
//     工具：没有官方的「零工具」开关。关掉 code_mode_host 后所有工具调用「fail closed」，加上 --disable 一组 feature 和 -s read-only；
//     关不掉的是 collaboration（开子代理，子代理同样没有可用工具）和只在 Plan 模式可用的 request_user_input。
//     已知挡不住的：全局的 $CODEX_HOME/AGENTS.md 仍会被它读进提示（项目里的 AGENTS.md 已用 project_doc_max_bytes=0 挡掉）。
//     会动用户目录的：~/.codex 下的日志库、models_cache.json、tmp/arg0-windows/ 下的辅助脚本、系统技能的解压；不落会话文件（--ephemeral）。
//
// 网页版（direct）：不列任何内置接口（见下一节）。

// ───────────────────────────── 两种后端（server / direct） ─────────────────────────────
//
// 同一份页面代码有两种跑法，只差在「谁去请求模型、接口列表和 key 存在哪」：
//   server —— 配着本地 server.mjs（压缩包版 / node server.mjs）：llm.js 请求同源的 /api/...（上一节），key 在服务端的 config.json。
//   direct —— 纯静态网页（Cloudflare Pages 等，没有任何 /api）：llm-direct.js 在页面里直接 fetch 用户填的 OpenAI 兼容接口。
// llm.js 对外的函数（generate / complete / listEndpoints / createEndpoint / updateEndpoint / deleteEndpoint /
// fetchEndpointModels / checkHealth / serializeMessages / samplerParamsFromPreset）签名和返回形状两种后端完全相同。
// 新增两个导出：backendKind() → Promise<'server'|'direct'>；setWriteGuard(fn)（见下面「并发」）。
// 再加一个：exportEndpointsForBackup() → [{name, baseUrl, models, apiKey?}]，是 API key 离开接口层的【唯一通道】，
//   只给 src/ui/backup.js 的「备份全部数据」用。direct：带 apiKey（没填的为 ''）；server：没有 apiKey 字段（页面读不到服务端的 key，
//   也不为此加任何服务端接口）。都不含 id、不含内置的 Claude Code。恢复用现成的 createEndpoint / updateEndpoint，不需要新通道。

/**
 * 怎么判定（llm.js detectBackend，每个页面生命周期只探一次，结果缓存）：
 *   - Node 里（没有 document / location：server.mjs、单元测试）→ 永远 server，不发探测请求。
 *   - 地址栏 ?backend=direct / ?backend=server → 强制（测试用）。
 *   - 否则 GET /api/health：2xx、正文是 JSON 对象、且 ok 是布尔值（true / false 都算）→ server；
 *     404、正文不是 JSON（静态站点常回 index.html）、网络错误、10 秒没响应 → direct。
 *
 * direct 后端的存储：页面自己的 IndexedDB（store.js 的 smalltalk / kv），单独一个键 'endpoints'，
 *   值的形状同 ServerConfigV2：{version: 2, endpoints: Endpoint[]}（Endpoint 含明文 apiKey）。
 *   不放进 'global'；整体备份读存储时只读 global / card:* / chat:* / preset:*，不会把这个键原样带走；
 *   接口（含 key）只经 exportEndpointsForBackup() 进入备份，且含 key 的备份一定整体加密（见「备份文件」）。
 *   「清空所有数据」会删掉库里所有键，包括它。
 *   读出来时和服务端读 config.json 走同一个清洗（sanitizeEndpoints）。
 *
 * direct 后端的 key：只在 llm-direct.js 内部、发请求的那一刻从存储读出来用；对外永远只给 PublicEndpoint。
 *   请求只带 Authorization 和 Content-Type 两个自定义头，credentials: 'omit'，redirect: 'manual'，referrerPolicy: 'no-referrer'。
 *
 * 内置的命令行类接口（claude-code、codex）在 direct 下：listEndpoints() 不返回它们（2026-11-22 改：用户嫌网页版里那行"未就绪"多余），
 *   页面上任何地方都不提 Claude Code / Codex。默认的 chatModel / memory.modelRef 仍是 claude-code，【不改写】它（数据拿回本地版照常可用），
 *   只是呈现成「还没选接口」：model-picker.js 的 refUnpicked(ref) = 指向内置 id、列表里没有、列表已读完。
 *   选择器显示「选择接口…」（一个用户接口都没有时「还没有接口」），顶栏告警「⚠ 还没选接口」/「⚠ 还没添加接口」；
 *   对它 generate / complete 报错「还没选聊天用的接口：到「接口」页添加……」；外置记忆在这种情况下不发请求、不记失败。
 *   对内置 id 的 update / delete / fetchEndpointModels 仍拒绝（"本地版才有的内置接口"）。checkHealth 的 error 也是中性的说法。
 *
 * 并发：direct 下接口列表和存档一样受「同一时间只有一个标签页写」的约束。llm.js 的 setWriteGuard(fn) 由界面层注入
 *   （tab-provider.js：只读标签页 / 清空数据后返回原因），增删改接口和「获取模型列表」（要写缓存）前先问它，非 null 就抛错。
 *   读写本身放在 store.transact 的同一个事务里。server 后端不受它影响。
 *
 * 与服务端共用的规则（src/openai-shared.js，server/config.mjs 和 server/openai.mjs 从这里转出去）：
 *   字段校验与长度上限（LIMITS）、接口数量上限 50、模型名清洗（cleanModels）、读存储时的清洗（sanitizeEndpoints）、
 *   新建 / 修改的合并（newEndpoint / patchEndpoint，含 key 与站点绑定：baseUrl 换 origin 且没给新 key → 清 key 和模型缓存）、
 *   公开版（publicEndpoint）、/models 结果的解析（parseModelList）、报错抹 key（scrub：原文 / JSON 转义 / URL 编码）、
 *   上游错误文字（extractErrorMessage / eventErrorText）、采样参数白名单（pickParams）、消息形状（toUpstreamMessages）、
 *   SSE 解析（createSseParser）、只取正文不取推理内容（contentOf）、
 *   流式 / 上游忽略 stream 返回整块 JSON 的判别（createCompletionReader；server.mjs 里是同样逻辑的内联写法）。
 *   首字节超时 60 秒、查模型超时 15 秒（服务端可用环境变量改）。查模型期间配置被改 → 不写缓存。
 *
 * RunPod 网关超时后自动重发（2026-12-08，规则和判定表在 openai-shared.js 同名一节，循环在 llm.js post，两种后端共用）：
 *   只有接口地址是 *.proxy.runpod.net、一个字正文都没收到、失败是网关超时类（HTTP 502/504/522/524、首字节超时、等了 ≥ 60 秒后网络中断）、
 *   不是用户停止，才原样重发同一个请求体（key 的去向不变），最多 3 次（共 4 次）、不等待；用完仍失败，报错后面接一句说明。
 *   这类地址的首字节超时放宽到 120 秒（网关自己约 100 秒掐断）。谁判断：网页版 llm-direct.js 在错误对象上打 gatewayRetry 标记；
 *   本地版 server.mjs 在错误 JSON 里加 gatewayRetry: true（服务端自己不重发）。同一次生成只有一份发送记录 / 用量；
 *   generate 的 onRetry({attempt, total}) 给界面（RP 占位楼「模型还在读提示，重新连接中（2/4）」）；setRetryListener 给杂项页日志记一行（只有次数）。
 *   手机自动请求的 3 分钟总超时照旧 abort（abort 后不再重发）；记忆队列每件活最多 4 次请求，连续 3 件失败才停 → 一轮最坏 12 次请求。
 *
 * 只有 direct 有的：fetch 抛 TypeError（跨域被拦 / 地址错 / 断网分不清）→ 翻译成列出几种可能、并提到压缩包版不受跨域限制的提示；
 *   https 页面请求 http:// 地址 → 混合内容的提示。redirect: 'manual' 在浏览器里得到 type 为 'opaqueredirect' 的响应，按重定向报错。
 *   读流用 res.body.getReader() + 流式 TextDecoder，不用 for await、不用 byob（iOS Safari）。
 *
 * 资源地址：页面代码里除了 server 后端的 /api/... 都是相对地址（站点可能挂在子路径下）。
 *   前端卡 iframe 的库（render.js FRAME_LIBS 的 path）在生成 srcdoc 时按宿主页面的 document.baseURI 算成绝对地址。
 *   2026-12-12 起：只带卡代码用到的库（frame-libs.js LIB_RULES；逃生开关 localStorage smalltalk.frameLibsAll='1' 恢复四个常用库总是带）；
 *   主页面按同一个地址 fetch 库文本（会话内每个库一次，离线缓存可答），内联进 srcdoc；没取到才写成上面的绝对地址外链。
 *   Font Awesome 用到的字重的 woff2 以 data URI 内联进 CSS（frame-libs.js FA_FONTS）。这些 vendor 地址打包时必须原样保留、进离线缓存清单。
 */

// ───────────────────────────── （第一版，已被上面取代）模型接口（provider） ─────────────────────────────
//
// 两种 provider：
//   'claude-code'  现有的：把 messages 压平成一段文本交给 `claude -p`
//   'openai'       OpenAI 兼容的 /chat/completions：messages 数组原样发过去（角色边界不再被压平）
//
// API key 只存在服务端：配置文件放在【用户主目录】下的 .smalltalk/config.json（不在项目目录里，
// 所以静态托管无论如何读不到它）。浏览器永远拿不到 key 明文——页面里会运行导入的第三方前端卡脚本，
// 即使有沙箱，也不该让 key 出现在任何浏览器可读的地方。

/**
 * 服务端保存的配置（磁盘上的形状）。
 * @typedef {Object} ServerConfig
 * @property {'claude-code'|'openai'} provider   当前用哪个
 * @property {{baseUrl: string, apiKey: string, model: string}} openai
 *           baseUrl 形如 https://api.example.com/v1 （不带 /chat/completions）
 */

/**
 * 浏览器能看到的配置：和 ServerConfig 一样，但 openai.apiKey 被换成 hasKey。
 * @typedef {Object} PublicConfig
 * @property {'claude-code'|'openai'} provider
 * @property {{baseUrl: string, hasKey: boolean, model: string}} openai
 * @property {{ok: boolean, path: string|null}} claudeCode   claude 可执行文件是否找到
 */

/**
 * HTTP 接口（server.mjs，仅 127.0.0.1，沿用现有的 Host / Origin 校验）：
 *
 *   GET  /api/config   → PublicConfig
 *   PUT  /api/config   请求体是 PublicConfig 的任意子集，另可带 openai.apiKey：
 *                        字符串非空 = 设置；空字符串 = 清除；不带这个键 = 保持不变。
 *                      → 更新后的 PublicConfig。任何响应里都不出现 key。
 *   GET  /api/models   → {models: string[]}  向当前 openai.baseUrl 的 /models 查询；失败时 {models: [], error}
 *
 *   POST /api/generate  在现有两种请求体上各加可选字段：
 *        {messages, model?, provider?, params?}     聊天
 *        {system?, prompt, model?, provider?, params?}   直通（外置记忆的压缩在用）
 *        provider 省略 = 用配置里当前的。model 省略 = claude-code 用其默认，openai 用配置里的 model。
 *        params 只对 openai 生效，是采样参数的白名单子集：
 *          temperature, top_p, frequency_penalty, presence_penalty, max_tokens,
 *          top_k, min_p, repetition_penalty（后三个给自己跑的模型用，仅在非中性值时由预设带出；其余键忽略）
 *        openai 下直通请求转成 messages：[{role:'system',content:system}?, {role:'user',content:prompt}]
 *        响应不变：分块纯文本流；出错时非 2xx + {error}。上游返回的错误信息要透传给用户看，但不能带出 key。
 *        只转发正文增量，不转发推理内容（reasoning_content 之类）。
 *
 * llm.js：generate / complete 的 options 增加 provider?: string、params?: object，原样放进请求体。
 *         另导出 getConfig() / setConfig(patch) / listModels()，以及
 *         samplerParamsFromPreset(preset) → params：从酒馆预设里取出上面白名单里的采样参数
 *        （预设里最大回复长度的键是 openai_max_tokens，对应到 max_tokens）。
 */

// ───────────────────────────── 上游用量 / 缓存命中（llm.js、openai-shared.js、ui/sent-log.js）─────────────────────────────

/**
 * normalizeUsage（openai-shared.js）的结果：各家不同写法的 usage 统一成这四项，没有的为 null（不是 0）。
 * cachedTokens 为 null = 上游根本没报缓存（界面不能显示成 0%）；为 0 = 报了、没命中。认不出的 usage 整个是 null。
 * @typedef {{inputTokens: number|null, cachedTokens: number|null, cacheWriteTokens: number|null, outputTokens: number|null}} NormalizedUsage
 *
 * generate(messages, {onUsage}) / llm-direct 的 post(body, {onUsage})：上游报了用量时，在回复结束前调用一次 onUsage(NormalizedUsage)；
 * 没报就不调用。llm.js 另有 setUsageListener(fn)：聊天生成（generate，不含 complete）拿到用量时也会调它，sent-log.js 靠它记「上次请求」。
 * 本地服务版的传递方式：请求体里的 usageId（一次性字符串）→ 服务端流结束时存内存 → 页面 GET /api/usage?id= 取一次（取走即删，取不到 = 没有）。
 */

// ───────────────────────────── 手机壳（src/ui/phone/，第一版：空壳）─────────────────────────────

/**
 * 手机壳只有外观和导航，**不存任何数据**（不写 IndexedDB / localStorage，不进备份；唯一例外是桌面图标的摆放，存 localStorage，见本节末尾）：状态全在内存里，刷新后回到锁屏（2026-11-29 起：打开 / 刷新页面时手机自动打开、停在锁屏，phone.js openPhoneAtBoot；浏览器测试用 cookie smalltalk_test_phone_closed=1 关掉这一下）。从桌面点应用 = 回到那个应用的首页（phone.js onAppHome）；收起再打开（没回桌面）= 回到原位；带目标的跳转（通知、收藏、openSettings(选择器)）照旧去目标。
 * （这里说的是壳本身。手机第一步起，Chat 应用、聊天预设、壁纸、表情包有了自己的数据，契约见文件末尾「手机第一步」一节；壳的导航状态仍只在内存里。）
 * Settings 里装着原来右侧面板的「杂项」页（src/ui/tab-misc.js；index.html 的 #tab-misc 节点在启动时被挪进来），所以备份、主题、手动模式等的存储行为和以前完全一样，手机壳自己仍不存任何东西。
 *
 * phone.js：initPhone()（app.js 启动时调一次；建好 #phone 挂在 body 末尾，接上顶栏 #phone-toggle）、
 *           openPhone() / closePhone() / togglePhone()（顶栏手机图标）、isPhoneOpen()（底部的 home 条已经没有了，2026-12-03：回桌面靠应用标题栏的返回、后退键、顶栏手机图标；「回到锁屏」没有入口，homebarTap 已删）、phoneView()（'lock' | 'home' | 应用 id）。
 *           #phone 一直在 DOM 里，收起只是 data-open="0"；里面的 .ph-persist 是给以后的音乐播放器留的常驻层。
 * apps.js：APPS = [{id, name, icon, kind: 'view' | 'exit'}]（桌面上的应用清单，顺序即桌面的默认排列：Settings、Reading、Music、Clippings、Meetup、Chat（2026-12-02）、Feedback（2026-12-09）；2026-12-05 加过的 Ideas 已在 2026-12-22 删除；用户可以拖动改，见下）、buildAppView(app, goHome)（一个应用的画面）。
 * statusbar.js：createStatusBar({lockTime, lockDate})（时间 / 信号 / 电量，都只读浏览器当下的状态）。
 * icons.js：icon(name) → <span class="ph-ico">（内联 SVG 线条图标）。
 *
 * 桌面图标的摆放（2026-12-02，第二版；纯逻辑 src/phone-desk.js，拖动 / 渲染 / 存储 src/ui/phone/desk.js）：
 *   · 桌面是一张看不见的格子，列数 / 行数按屏幕算（gridSize）：列数 = 可用宽度 ÷ MIN_CELL_W(88px) 向下取整、至少 4；行数 = 可用高度 ÷ MIN_ROW_H(96px)、至少 5
 *     （高度先让出底部「正在播放」小条）。ResizeObserver 盯着桌面容器，尺寸一变就重算。每个应用占一格，格子可以空着。
 *   · 位置 = [行, 列]（从 0 起）。DeskLayout = { [应用 id]: [行, 列] }，是某个列数下的布局；默认排列 = APPS 的顺序按当前列数从左上起行优先排。
 *   · 存储 DeskStore = localStorage['smalltalk.deskLayout'] = { "<列数>": DeskLayout }，按列数分别记（这台设备的界面偏好，见 data-inventory.js LOCAL_STORAGE_PREFS；
 *     不进整体备份、恢复时不动）。在某个列数下拖过一次就记下这个列数的整份布局；没记录的列数从最接近的列数推（一样近取少的；行列原样搬，
 *     超出列数或撞格的放进第一个空格），都没有 = 默认排列。旧格式（第一版的 { 应用 id: 格子序号 }）读入时按 4 列转换（parseStore）。
 *     读入一律 parseStore + layoutFor/normalizeLayout：坏数据回默认，位置必须是 [整数行, 0..列数-1] 且没被前面的应用占（先到先得），缺的应用放第一个空格。
 *   · 行数不够、存着的位置在可见行之外：显示时挪进第一个空格（visibleLayout），存储不改；拖动后只有显示位置变了的应用记新位置（applyVisibleMove）。
 *   · 长按（450ms，期间移动不超过 8px）图标进入拖动：松手落在空格 = 移过去，落在别的图标上 = 交换，落在格子外 = 回原位；普通点按照旧打开应用；拖动不是后退键的层。
 *   · DOM 顺序 = 视觉顺序（行优先）：Tab 顺序、打开手机时焦点落在"第一个应用"都按位置。界面上没有「恢复默认排列」入口（2026-12-14 删了）。
 *   · 连片装饰（只在对应主题下）：
 *       bubble gum：groups8 按八个方向相邻分组，每组一块全息面板 = 外接矩形（deskPanels）；矩形可以重叠，叠放次序 stackOrder：越靠右下（r2+c2，再比 r1+c1……）越在上面。
 *       mi vida：joinsH 同一行左右紧挨着的图标标 data-join-l / data-join-r，方包向那一侧延伸到格子边、边对边相接（共用一条撕口虚线）；上下挨着不相连。
 */

// ───────────────────────────── 手机第一步：单聊、聊天预设、壁纸、表情包（契约，2026-11-28；用户已回答全部 8 个问题） ─────────────────────────────
//
// 范围：docs/new-features-plan.md 第 3 节（手机里的 Chat 应用 = 单聊；聊天预设；壁纸）+ 第 4 节的表情包。发图片、主动消息、拉群、朋友圈、音乐、读书不在这一步，
// 但下面的形状给它们留了位置（见本节末尾「给后面留的路」）。
//
// 用户 2026-11-28 定下的 8 条（契约草案里的「暂定」都按这几条改过了）：
//   1. 删卡时用到它的会话留着、只能看（能看、能删、能看收藏，不能再聊）；删卡的确认框里说一句有几个会话用到它。
//   2. 壁纸两张（锁屏、桌面；2026-11-29 加了第三张：聊天背景），算「设置」；可以是动图（GIF、动态 WebP 原样存，最多 5 MB），视频不做。
//   3. 手机聊天可以另选模型（PhoneRecord.modelRef），默认跟 RP 的 chatModel；当前选择，存本机、不进备份。
//   4. RP 正在生成时手机照样能发，互不影响。
//   5. 重新生成 = 替换最后一批。
//   6. 第一版不做记忆；默认带的历史从 40 个气泡提到 300 个（仍受 contextTokens 约束）。给以后留字段名 ChatPreset.memory（想法：复用 RP 那套、每 10 轮压一段）。
//   7. 输入框里一行一个气泡。
//   8. 世界书和 RP 是通的：这张卡在 RP 里现在生效哪些，手机就用哪些，每次生成时现算（books.js entriesForCard，RP 的 allEntries 也用它）；会话里不存世界书的选择。
//      表情的描述不发给模型。
// 会影响行为的几条集中在 src/phone-data.js 的 PHONE_CHOICES 一张表里（重新生成、记忆、发送方式、表情描述），以后改主意多半只改那张表。
//
// 2026-11-29 用户改的（下面各个 typedef 已经按这几条改过；数据层上线时还没有界面，所以没有真实的旧数据：旧字段读到就丢，不迁移）：
//   1. 一张卡只有一个会话（「好友」）：加好友时这张卡已经有会话 → 拒绝（phone-store.js addFriend 抛错）；界面「添加朋友」只列 cardsWithSession() 之外的卡。
//      读入 / 恢复备份时【容忍】同一张卡有好几个会话（恢复是并集，不丢内容），列表照常都返回。
//   2. 不再从「人设」页选人设：PhoneSession.personaId 作废（读到就丢）。改成两样：
//      PhoneSession.intro（加好友时写的「好友验证消息」，固定进这个会话每次的提示，作为「关于{{user}}」的内容；加好友时也作为第一个用户气泡写进去）、
//      PhoneRecord.profile（手机里的「个人设置」：网名（昵称，不是真名——真名写在 intro 里）、个性签名、头像）。发给模型的人设怎么拼见 PhonePromptArgs.persona。
//   3. 清空聊天记录（phone-store.js clearSessionMessages）：消息清空、收藏跟着没，intro 和别的设置留着。「删除好友」= deleteSession。
//   4. 聊天背景：壁纸多一个位置 chat（所有会话共用一张），规则和 home 完全一样。
//   5. 输入框里整行恰好是「[表情:名字]」且库里有这个名字 → 那一行发成表情气泡（规则同 SplitReply 第 4 条，phone-reply.js userParts）。
//   6. 未读总数（phone-store.js unreadTotal，同步，从内存里的目录算）：给桌面 Chat 图标和顶栏手机图标的角标。
//   7. Clippings（摘抄）里【不要】「手机」分组：手机的收藏在 Chat 应用的个人设置 →「收藏」里看（phone-store.js listFavorites）。
//   8. profile 算「设置」，和壁纸一样：进整体备份（头像图内联）、空浏览器直接用、已有数据时并进那句问话（叫「手机个人资料」）。
//
// 总原则：
//   - 手机是全局的、独立的模式：会话数据自己存，和剧情存档（ChatRecord）不互通；不进 state（state 的形状不变，「当前卡的当前存档」那一套不碰），
//     不进 'global'（global 每次 RP 保存都可能重写；isPristineGlobal 靠它判断「出厂默认」）。
//   - 卡、聊天预设【引用】（存 id），不拷贝（人设 2026-11-29 起不再引用，见上面第 2 条）；被引用的东西改了，会话跟着变；被删了，会话照样能打开（见「被引用的东西变了」）。世界书不存，每次现算。
//   - 没用过手机的人：下面这几种键一个都没有（第一次真写东西才建）；记录上的可选字段默认值时不写。
//   - 所有记录上不认识的字段原样保留（以后的版本加的），只挡 __proto__ / constructor / prototype——旧版本页面读写一次不会把它们丢掉。
//   - 都不含 API key；会发给模型的只有：会话消息、聊天预设的文字、卡 / 这张卡在 RP 里生效的世界书、表情的名字（描述不发）、
//     「我」的名字（profile.name，没有就是固定的「对方」；RP 的人设一概不读）/ 个性签名 / 这个会话的 intro。图片（含头像）永远不发。
//   - 手机聊天【不跑任何正则】：RP 的全局 / 预设 / 卡的正则，显示的、发送的都不跑（理由见 BuildPhonePrompt 的「不做」）。
//
// 存储键（IndexedDB smalltalk / kv，和别的键并列；纯逻辑 src/phone-data.js、备份 src/phone-backup.js，读写 src/ui/phone/phone-store.js，生成 src/ui/phone/phone-gen.js）：
//   'phone'                   → PhoneRecord   手机这一层的小记录：聊天预设、表情库目录、三张壁纸的指向、个人资料、手机里的「当前选择」
//   'phonechat:<sessionId>'   → PhoneSession  一个会话：引用了谁 + 全部消息 + 收藏
//   'phoneindex'              → PhoneIndex    会话目录（列表页只读它，不把每个会话整条读出来）。能重建（同 'index:<cardId>'）
//   'phoneimg:<imageId>'      → PhoneImage    一张图（壁纸、一个表情，或个人头像）的字节。和目录分开存：目录要常驻内存、每次拼提示都要读表情名字，图片不用
// 图片存 data URL 字符串，不存 Blob（和卡头像 CardRecord.avatar 一个做法）：整体备份现在是一个 JSON 文件，data URL 直接放得进去、
//   跟着整个文件加密，backup-crypto.js / exportSelfCheck 都不用改；代价是比 Blob 大三分之一、读进内存也是字符串。
//   以后的音乐（几 MB 一首）不走这条：它存 Blob、备份时放 zip 里不加密的文件夹（第 8 节），和这里的图片互不影响。

/**
 * 'phone'：手机这一层的小记录。第一次写（建第一个聊天预设 / 传第一个表情 / 换壁纸 / 选手机用的模型 / 新建第一个会话）时才建。
 * @typedef {Object} PhoneRecord
 * @property {1} v                              形状版本（以后要整体换形状时用；现在只认 1，读到别的数字照「不认识的字段」处理、整条按 1 读，不报错）
 * @property {ChatPreset[]} [presets]           聊天预设库（【内容】）：用户新建 / 复制 / 导入的，加上改过的 'default'。没有 = 只有内置默认那一份。顺序 = 预设库列表的显示顺序（2026-12-05 起是库，见文件末尾「补记」B）
 * @property {string} [defaultPresetId]         私聊默认用哪一套聊天预设（【设置】，进备份；2026-12-30 以前是私聊群聊共用的「全局默认」）。默认 'default' 时不写；指向的那套不在库里 = 丢掉（补记 B）
 * @property {string} [groupDefaultPresetId]    群聊默认用哪一套（2026-12-30，【设置】，进备份）。没有 = 跟私聊默认；见末尾「补记：聊天预设分私聊默认和群聊默认」
 * @property {{sticker?: false, transfer?: false, takeout?: false, appoint?: false, avatar?: false, moment?: false, member?: false, webImage?: false, webPage?: false}} [rules]
 *                                              「规则」九个开关（【设置】，进备份）。只写关掉的，全开 = 不写这个键（补记 A）
 * @property {PhoneStickerMeta[]} [stickers]    表情库目录（【内容】）：名字、可选的文件夹 folder 和链接 url、对应哪张图。图片字节在 'phoneimg:<id>'（有 url 的没有本机图）。顺序 = 表情面板的顺序
 * @property {{lock?: string, home?: string, chat?: string}} [wallpaper]   三张壁纸（用户定的）：锁屏 lock、桌面 home、聊天背景 chat（2026-11-29 加的，所有会话共用一张），
 *                                              值是 'phoneimg:<id>' 的 id。各自可以没有 = 用主题自带的 CSS 壁纸；
 *                                              都没有 = 不写这个键。【算「设置」】（见「备份和恢复」）。可以是动图（见 PhoneImage）。三个位置的规则完全一样（phone-data.js WALLPAPER_SLOTS）
 * @property {PhoneProfile} [profile]           手机里的「个人设置」（2026-11-29 加的）。【算「设置」】，和壁纸一样（见「备份和恢复」）。三样都没有 = 不写这个键
 * @property {ModelRef} [modelRef]              手机聊天用的「接口 + 模型」（用户定的：可以另选）。【当前选择】：存本机、不进备份。没有 = 跟着 RP 的 state.chatModel 走（phone-data.js phoneModelRef）
 * @property {string} [lastPresetId]            上次新建会话时选的聊天预设 id（新建会话框的预选）。【当前选择】：不进备份；指向的预设不在了 = 'default'
 *
 * 读入容错（phone-data.js normalizePhoneRecord）：不是对象 = 没有；presets / stickers 不是数组 = 没有，坏项丢掉（规则见各自的 typedef）；
 *   wallpaper 的每个位置各自不是非空字符串 = 那个位置没有（草案里的旧形状 {image} 读到时当锁屏、桌面两处共用这一张，phone-data.js normalizeWallpaper）；
 *   profile 见 PhoneProfile；modelRef 形状不对 = 没有（跟着 RP 走）。坏数据不能让手机打不开，也不能清掉别的东西。
 */

/**
 * 手机里的个人资料（PhoneRecord.profile；2026-11-29 用户定的：不再从 RP 的「人设」页选人设，手机里有自己的名字 / 签名 / 头像）。
 * @typedef {Object} PhoneProfile
 * @property {string} [name]       【网名 / 昵称】，不是真名（用户 2026-11-29 补充的）：真名由用户写在加好友的验证消息（PhoneSession.intro）里——
 *                                 加好友弹窗要提示用户在验证消息里写上真名（界面的事）。去首尾空白、压成一行、最长 40 字（按码点）；空 = 不写。
 *                                 没有 = 发给模型时 {{user}} 是固定的「对方」（phone-data.js PHONE_USER_FALLBACK；2026-11-29 用户定的：手机和 RP 的人设分开，不借 RP 人设的名字）。
 *                                 界面上没起网名时显示的占位字是界面的事，和发给模型的这个无关
 * @property {string} [signature]  个性签名：去首尾空白、压成一行、最长 100 字；空 = 不写
 * @property {string} [avatar]     头像：'phoneimg:<id>' 的 id。上传规则同表情（phone-data.js imagePlan kind 'avatar'）：静态图长边超过 512 缩到 512 存 PNG，
 *                                 动图原样、最多 1 MB；换头像 = 新图写进去、指过去、旧图（没有别处在用的话）删掉，一个事务（phone-store.js setPhoneAvatar / clearPhoneAvatar）
 * @property {string} [avatarDesc]  头像的描述 / [avatarAt] 换头像的时间 / [avatarAsked] 问过模型的那张头像 id（2026-11-29，见文件末尾「头像」；只在有 avatar 时认）
 * 规范化（phone-data.js normalizeProfile）：不是对象 = 没有；每个字段各自按上面的规则，不对就丢；三样都没有 = null（不写 profile）。不认识的字段原样保留。
 * 发给模型：name（没有就是「对方」）和 signature，见 PhonePromptArgs.persona。头像永远不发。
 */

/**
 * 聊天预设：我们自己的小格式（不是酒馆预设，不在酒馆预设上加东西——酒馆预设要原样导出回酒馆）。纯逻辑 src/phone-data.js。
 * 编辑界面（2026-12-05 起）：Chat 应用 →「Me」→「聊天预设」是一个【预设库】——新建 / 复制 / 改名 / 编辑 / 导入 / 导出 / 删除，「默认聊天预设」不能删（可以恢复出厂）；会话右上角菜单「聊天预设」给这个会话单独选一套。
 *   （2026-11-29 最初只有默认那一份、不能新建；那一版的说法作废。契约在文件末尾「补记」B。）「最多带几条历史」（history）在 Me 首页单独一行可改。
 * 一个会话用哪个预设（解析链，phone-data.js resolvePreset）：PhoneSession.presetId（在库里或是 'default'）→ PhoneRecord.defaultPresetId → 'default'。
 * @typedef {Object} ChatPreset
 * @property {string} id            我们生成的 id；'default' 是保留 id = 「默认聊天预设」（见下）
 * @property {string} name          给人看的名字（可重复；导入 / 恢复时撞名加「 (2)」，同 RP 预设）
 * @property {string} createdAt     ISO
 * @property {string} updatedAt     ISO（内容或名字改动时）
 * @property {Array<{id: string, name: string, content: string, enabled: boolean}|{id: string, marker: 'profile'|'rules'|'history'}>} blocks
 *                                  【2026-12-08 起预设的文字是这个有序条目数组，见文件末尾「■ Q. 条目式聊天预设」】。下面的 system / traits / format 三格是【旧形状】：
 *                                  读入时迁移成 id 'sys' / 'traits' / 'format' 的三个条目（中间插占位），规范化后的预设上不再有它们；下面对它们的说明现在说的是那三个条目的出厂内容和拼法
 * @property {string} system        （旧形状）系统提示的模板。宏照常替换（macros.js：{{char}} {{user}} {{description}} {{personality}} {{scenario}} {{persona}} 等），
 *                                  替换后连续三个以上的换行压成两个、去首尾空白（卡里空着的字段不会留下一串空行）
 * @property {string} traits        「性子和习惯」（界面上这么叫，2026-12-03 加）：懂多少 / 脾气和底线 / 留意时间，默认 DEFAULT_TRAITS 三段。私聊和群聊都紧跟在 system 后面拼（私聊过宏、群聊原样）；空串 = 用户清空了，不拼；缺 / 不是字符串 = 默认（补记 C）
 * @property {string} format        「怎么回」的说明：告诉模型发短消息、一行一条、只输出聊天消息本身（不要状态栏 / 标签 / 代码块等）。按需发（「发几条看这次想说多少……最多 {{maxBubbles}} 条，不要每次都发满」）。只认一个我们自己的占位符 {{maxBubbles}}（换成下面那个数）
 * @property {number|null} maxBubbles    一次最多几条（写进 format；切分时只当参考，见 SplitReply）。整数 ≥ 1，默认 5；保险上限 999（只防手滑，界面不提）。【null = 没填 = 不限】：{{maxBubbles}} 换成「不限」，splitReply 不并气泡，群里也不限（groupMaxBubbles(null) = null）；数字时群里 = ×2、不再封顶 12。字段缺失（旧数据 / 别家导入）= 默认 5，和 null 不同（2026-12-15）
 * @property {number|null} history   带上最近多少个气泡（整数 0–2000，默认 300；0 = 一条都不带）。【null = 没填 = 全部带上】（含并进来的群消息 / 朋友圈事件）；contextTokens 的预算丢楼照旧。缺失 = 默认 300（2026-12-15）。两个 null 都原样存进预设 / 导出文件 / 备份
 * （stickers / stickerHint / webImage / webPage 四个字段【不在预设上了】：表情提示是固定常量 phone-data.js STICKER_HINT，三个开关搬进了 PhoneRecord.rules；预设上读到这四个键就丢，不当未知字段保留。）
 *   （history 的单位是 PhoneMessage 条数，不是轮数；默认 300 是用户定的：短消息字很少，40 太短。上面已写 null 的意思）
 * @property {number} contextTokens 这次请求的上下文上限（估算 token，tokens.js），给回复留 params.max_tokens（没有就留 400）。整数 1000–2000000，默认 200000（2026-11-29 从 16000 调大，当保险丝用，界面上没有输入框；
 *                              存下来的值等于旧默认 16000 的读入时按新默认处理）。
 *                                  超了从最老的气泡开始丢（只影响这一次发送）；系统提示本身就超了 → 只发系统提示和最新的一条用户消息，并在界面上提示
 * @property {boolean} timeHint     在最后加一句「现在是几月几日 星期几 几点几分」（默认 true）。放在【最后】而不是系统提示里：放前面会让接口的前缀缓存每分钟断一次。2026-12-15 起含义扩成「跟随现实时间」的总开关（字段名不变），见末尾「补记：跟随现实时间」
 * @property {{temperature?: number, top_p?: number, frequency_penalty?: number, presence_penalty?: number, max_tokens?: number, top_k?: number, min_p?: number, repetition_penalty?: number}} params
 *                                  采样参数，原样当 generate 的 params（openai-shared.js pickParams 白名单，命令行类接口忽略）。默认 {temperature: 0.9, max_tokens: 400}
 *   以后加的（这一步不做，读到就原样保留）：proactive（主动消息的开关 / 每日上限 / 间隔）、moments（朋友圈每日上限）、group（拉群时的格式说明）、
 *   memory（手机聊天的外置记忆。第一版不做（用户定的）；用户的想法：复用 RP 那套、改成「每 10 轮对话压一段」，字段大概是 {enabled, every: 10}）
 *
 * 「默认聊天预设」（id 'default'）：
 *   - 内置一份（phone-data.js DEFAULT_CHAT_PRESET，冻结的常量，不存）。用户没改过时 PhoneRecord.presets 里没有 'default' 这一项，用的就是内置的。
 *   - 用户在「预设」页改它 = 把改过的整份以 id 'default'、名字「默认聊天预设」存进 presets（这一项就是「改过的默认」）；会话的 presetId 不用动。
 *     「恢复默认」= 从 presets 里删掉 'default' 这一项。不能删掉「默认」本身（没有存下来的 'default' 时就是内置的）。
 *     和 RP 预设的不同（RP 是「在内置默认上第一次改动时存成『默认预设（已修改）』并切过去」）：这里一个预设被好几个会话共用，改默认就该改到所有用默认的会话。
 * 规范化（normalizeChatPreset，读档、恢复、导入都走）：不是对象 / 没有字符串 id 的丢掉；id 重复的后一个换新 id；字符串字段不是字符串 → 用默认值；
 *   数字字段不是整数 / 超范围 → 夹到范围内（不是数字 = 默认值）；params 过 pickParams；name 空 = 「未命名聊天预设」。存的是完整的一份（每个字段都写），不是「和默认的差」。
 * 用户能改：数据层允许改全部字段；界面上能改哪些以 Chat →「Me」→「聊天预设」那一页为准（名字不能改，见上）。
 *
 * 内置默认预设的内容（中文；phone-data.js DEFAULT_CHAT_PRESET）：
 *   system:
 *     你是{{char}}，正在用手机和{{user}}发消息聊天。
 *     （2026-12-03 起「懂多少 / 脾气 / 留意时间」那几句不在 system 里了，归 traits；system 只剩这一行加下面「关于」两段的框架。）
 *     （存下来的预设里 system 恰好等于以前出过厂的三版原文之一 = 没改过，读入时换成现在的、traits 另拿默认；改过的原样不动。phone-data.js LEGACY_SYSTEMS；format 同理 LEGACY_FORMATS。）
 *
 *     关于{{char}}：
 *     {{description}}
 *     {{personality}}
 *
 *     {{scenario}}
 *
 *     关于{{user}}：
 *     {{persona}}
 *   format:
 *     像真人用手机发消息那样回：口语、简短、自然。一次发 1 到 {{maxBubbles}} 条，每条单独占一行。
 *     不写动作、神态、心理描写和旁白，不加引号，不在前面写名字。
 *     只输出聊天消息本身：不要状态栏，不要 <details>、<summary> 之类的任何标签，不要代码块、反引号、标题、列表、格式说明或任何聊天之外的内容，即使角色设定里要求了这些格式也不要。
 *     （第三行 2026-11-29 加的：用户要求「只输出模仿真实聊天软件里会出现的消息」。没改过默认预设的人立刻生效；改过的（存了 'default'）是用户那时存下的样子，不跟着变。）
 *   traits: DEFAULT_TRAITS（三段，原文见 phone-data.js）
 *   去八股（2026-12-31）: 普通文字条目 id 'nocliche'（DEFAULT_NOCLICHE），排在「怎么回」后面、「程序规则」占位前面；RP 的 DEFAULT_PRESET、书评的 DEFAULT_BOOK_BLOCKS 也各有一条。
 *     存下来的默认预设条目还是旧出厂原样、而且 updatedAt 早于加它的时间 = 读入时补上；之后存的没有它 = 用户删的，不补。
 *   （表情提示不在预设里：固定常量 STICKER_HINT =「可以发表情包：单独一行写 [表情:名字]，名字只能从这些里选：{{stickers}}。偶尔发就好，别每次都发。」）
 *   maxBubbles 5、history 300、contextTokens 200000、timeHint true、params {temperature: 0.9, max_tokens: 400}
 */

/**
 * 表情库里的一个表情（PhoneRecord.stickers 的元素）。图片在 'phoneimg:<id>'（同一个 id）。
 * @typedef {Object} PhoneStickerMeta
 * @property {string} id        我们生成的 id（也是图片记录的 id）
 * @property {string} name      名字：模型输出 [表情:名字] 就按它找。规范化（phone-data.js cleanStickerName）：去首尾空白、压成一行、去掉 [ ] : ：、最长 40 字；
 *                              空了不收。库里不重名（上传 / 改名 / 导入时撞名：上传和改名拒绝并说明，导入和恢复加「 (2)」）
 * @property {string} [folder]  文件夹（可选，一层，最长 30 字；没有 = 未分组）。【没有文件夹表】，文件夹由表情现算；不进提示（补记 G）
 * @property {string} [url]     链接（可选，只认 http(s)、≤ 2000 字）：有 url 的表情【没有本机图】，显示时从这个网址加载（补记 G）。
 * （desc「描述」2026-12 起没有了：读入时丢掉。）
 * @property {number} at        加进来的时间（毫秒）
 *
 * 读入容错：不是对象、没有 id、名字规范化后空了 → 丢掉；名字重复的后一个加「 (2)」；对应的 'phoneimg:<id>' 不在 → 照样留在目录里，显示成「图片丢了」，
 *   用户可以删（不自动删：可能只是这次读失败）。反过来没有目录项指着的 'phoneimg:*'（孤儿图）：【也不自动删】（B 阶段定的：写入都是目录和图一个事务，
 *   正常不会有孤儿；真有了多半是记录读坏了，这时删图就是丢数据）。phone-data.js orphanImageIds 只给以后的「清理」按钮用；整体备份不带孤儿图。
 * 上传（界面，规则在 phone-data.js imagePlan / isAnimatedImage）：动图（GIF、带动画的 WebP）一律原样（缩了就不动了），超过 1 MB 拒收；
 *   静态图长边超过 512 像素的等比缩到 512 存 PNG（留透明），不超过的原样（超过 1 MB 拒收）。一个库最多 500 个。名字默认取文件名去扩展名。
 * 删除：目录项和图片在同一个事务里删。已经发过它的消息照旧在，显示成文字「[表情:名字]」（见 PhoneMessage.sticker）。
 * 单独导出 / 导入（界面在 Chat 应用 →「Me」→「表情包库」）：一个 JSON 文件 {format: 'smalltalk-stickers', version: 1, stickers: [{name, dataUrl}]}（明文，不含 key；旧文件里的 desc 读入时丢掉）；
 *   导入 = 并集，规则同下面「备份和恢复」的表情。
 */

/**
 * 一张图（'phoneimg:<id>'）。只有字节和尺寸，是谁的图由引用它的那一方（表情目录 / 壁纸 / 个人头像 PhoneProfile.avatar）决定。
 * @typedef {Object} PhoneImage
 * @property {string} id
 * @property {string} dataUrl   'data:image/...;base64,...'（只认 image/png、image/jpeg、image/webp、image/gif 四种，别的读入时当坏图）
 * @property {number} [w]       像素宽（知道就写，界面排版用）
 * @property {number} [h]
 * 壁纸上传（用户定的：可以是动图；规则在 phone-data.js imagePlan）：动图（GIF、带动画的 WebP，看文件头 isAnimatedImage）原样存、不缩不转码，超过 5 MB 拒收；
 *   静态图长边超过 2048 的等比缩到 2048 存 JPEG（质量 0.85；壁纸不需要透明），不超过的原样（超过 8 MB 拒收）。视频不做（不是这四种图片的一律拒收）。
 *   换壁纸 = 新图写进去、PhoneRecord.wallpaper 那个位置指过去、旧图（别的位置 / 头像没在用的话）删掉，一个事务（phone-store.js setWallpaper / clearWallpaper）。
 *   三个位置（lock / home / chat）规则一样。个人头像的上传规则同表情（见 PhoneProfile.avatar）。
 */

/**
 * 一个会话（'phonechat:<sessionId>'）。
 * @typedef {Object} PhoneSession
 * @property {string} id
 * @property {string[]} cards        参与的角色卡（CardRecord.id）。单聊 = 恰好一个；【现在就是数组】，给拉群留的（见「给后面留的路」）——单聊的代码一律读 cards[0]。
 *                                   为什么不先存一个 cardId、拉群时再迁移：迁移要动所有已有会话和备份格式；数组从第一天起就能装一个，代价只是多一对括号
 *                                   【一张卡只有一个会话】（2026-11-29 用户定的，会话 = 「好友」）：加好友（phone-store.js addFriend）时这张卡已经有单聊会话 → 拒绝；
 *                                   读入 / 恢复时容忍同一张卡有好几个（恢复是并集，不丢内容；列表照常都显示）。「有没有」按 cards 恰好是 [这张卡] 认（以后的群聊不算）
 * @property {string} [intro]        好友验证消息（2026-11-29 加的）：加好友时用户写的一段话。去首尾空白、最长 500 字（按码点，可以换行）；空 = 不写。
 *                                   【固定进这个会话每次发送的提示】，作为「关于{{user}}」的内容（见 PhonePromptArgs.persona）；加好友时也作为第一个用户气泡写进去
 *                                   （之后那个气泡就是普通消息，删改不影响 intro；改 intro 走 setSessionOptions，也不动那个气泡）。
 *   （旧的 personaId——「用哪个人设」——2026-11-29 作废：读到就丢。手机里的身份改成 PhoneRecord.profile + intro。）
 * @property {string} [presetId]     这个会话单独选的聊天预设（ChatPreset.id）。【没有 = 跟全局默认 PhoneRecord.defaultPresetId】；'default' 也是一个明确的选择、照留（补记 B / D）
 * @property {string} [myName]       「我的姓名」（2026-12-03）：去首尾空白、最长 30 字，空 = 不写；设了就让提示里指代用户的名字改用它（补记 D）
 *   【没有世界书的字段】（用户定的：和 RP 是通的）：每次生成时按 books.js entriesForCard(卡, 卡 id, 额外世界书) 现算——卡自带的那本看它的整本开关，
 *   额外世界书看每本的启用开关和生效范围 / 绑定。RP 那边一改，手机下一次生成就跟着变。契约草案里的 worlds 字段读到就丢掉。
 * @property {string} [title]        会话名（可选；没有 = 显示卡名）
 * @property {string} createdAt      ISO
 * @property {string} updatedAt      ISO：消息变了（发、收、编辑、删）才更新；改设置、标已读、改收藏不算
 * @property {number} readAt         已读到什么时候（毫秒）：role 'assistant' 且 at > readAt 的消息算未读。打开会话 / 新消息出现在打开着的会话里时设成最新一条的 at
 * @property {PhoneMessage[]} messages   旧 → 新（按 at 递增；at 相同按数组顺序）
 * @property {Highlight[]} [favorites]   收藏（见下面「收藏」）。一条都没有时不写
 * @property {true} [pinned]         置顶（会话列表排在最前）。只在置顶时写
 * @property {{img: string, desc?: string}} [chatAvatar]   角色在手机 Chat 里的聊天头像（2026-11-29，见文件末尾「头像」）
 * @property {{img: string}} [chatBg]   这个会话自己的聊天背景（2026-12-15，见文件末尾「补记：按会话的聊天背景」）
 * @property {number} [avatarSeen]  「对方刚换了头像」已经告知到哪一次（= PhoneProfile.avatarAt；见「头像」C）
 * 「只能看」（引用的卡被删了，用户定的）：不落盘，每次按「现在存储里有哪些卡」现算（phone-data.js sessionCardsMissing、phone-store.js sessionLocked）。
 *   卡从备份里回来了（同一个 id），会话自己就又能聊了。
 *
 * 规范化（normalizeSession，读档、恢复都走）：不是对象 / 没有 id → 整条当坏记录（界面列表里不出现，记录不删，同 RP 的坏存档）；
 *   cards 不是数组 → []（= 卡不在了的会话，见下）；里面不是非空字符串的丢掉、重复的只留一个；personaId（作废的）丢掉；intro 按上面的规则（不是字符串 = 没有）；presetId 不是非空字符串 → 删掉（2026-12-05 起 'default' 也照留，见补记 B）；myName 按上面的规则；
 *   worlds（旧的）丢掉；messages 不是数组 → []，坏消息丢掉（见 PhoneMessage）；favorites 按消息清洗（highlight.js storedHighlights + 下面的 phoneDoc），另外只留 whole 的（手机里没有「划一段」的入口，半段的当坏数据丢掉）；
 *   readAt 不是数字 → 最后一条消息的 at（全算已读，宁可少一个红点也不要一屏假未读）。
 */

/**
 * 会话里的一条消息 = 屏幕上的【一个气泡】。模型一次回好几条 = 好几条 PhoneMessage，共用同一个 gen。
 * 为什么一条一个气泡、不是「一条回复里分几段」：收藏是按气泡收的（HighlightDoc 的一段 = 一个气泡）；每个气泡有自己的时间（主动消息要往回填时间）；
 *   拉群时同一次回复里的气泡说话人不同；删 / 编辑也按气泡来。
 * @typedef {Object} PhoneMessage
 * @property {string} id          我们生成的 id（会话内唯一）。以后引用回复、通知跳转、主动消息去重用；楼号（下标）仍是收藏的位置
 * @property {'user'|'assistant'|'system'} role   'system' 留给以后的灰色提示行（「对方撤回了一条消息」之类）：这一步不产生；读到的照常显示、【不发给模型】
 * @property {string} content     原文。表情气泡的原文就是「[表情:名字]」一整条（发给模型的也是这个样子）
 * @property {number} at          时间（毫秒）
 * @property {string} [gen]       同一次生成出来的气泡共用的 id（只在 assistant 的气泡上）。「重新生成」「这一批」都按它认
 * @property {string} [sticker]   表情气泡：表情的 id（PhoneStickerMeta.id）。接收时（SplitReply 认出了库里的名字）/ 用户从面板发表情时写上。
 *                                显示：id 找得到 → 画那张图；找不到（删了、恢复时没带表情）→ 按 content 里的名字再找一次；还找不到 → 显示成灰色的文字「[表情:名字]」。
 *                                发给模型时：id 找得到就用它【现在】的名字拼「[表情:名字]」（改过名也对得上），找不到就用 content 原样
 * @property {string} [from]      说话人（CardRecord.id）。单聊不写（= cards[0]）；拉群时写
 * @property {string} [image]     图片气泡（2026-11-29 加的，见本节「发图片」）：'phoneimg:<id>' 的 id。只在用户的气泡上出现；content 固定是「[图片]」（PHOTO_TOKEN）
 * （2026-12 起还有可选的 received / pic / unseen / notice 四个字段：转账和外卖的领取时间、外卖配图网址、「请求发出后用户新发的消息」、群通知条。形状和读入规则见文件末尾「补记」E。）
 * @property {{q: string, thumb?: string, full?: string, page?: string, title?: string}} [webimg]   角色搜图的气泡（2026-11-29，见本节末尾「角色搜图」）：只在 assistant 的气泡上；
 *                                content 是「[图片:关键词]」原文。q = 关键词；thumb = 搜到的缩略图地址、full = 原图地址、page = 维基共享资源的文件页、title = 标题；没有 thumb = 没搜到
 *                                （显示成一句文字）。和 image 是两回事：这里没有本机存储的图，只有网址
 * 规范化：不是对象 / content 不是字符串 → 丢掉；role 认不出 → 丢掉；id 缺 / 重复 → 补确定的 'm-<下标>'；at 不是数字 → 前一条的 at（第一条 → 0）；
 *   gen / sticker / from / image 不是非空字符串 → 删掉。不认识的字段原样保留。
 *
 * 粒度（phone-data.js 的纯函数，界面调它们、再交给 phone-store.js 写）：
 *   发送：输入框里的每一行变成一个用户气泡（空行丢掉，用户定的）——和模型「一行一条」对称；一次「发送」= 加这几个气泡 + 请求一次回复。
 *     输入框空着点发送 = 不加气泡、直接请求一次（「让 TA 接着说」）。
 *     表情行（2026-11-29）：切行之后，整行恰好是一个「[表情:名字]」（全角冒号也认），名字按 SplitReply 第 4 条在库里找得到 → 那一行写成表情气泡
 *     （规范的 content「[表情:库里的名字]」+ sticker id）；找不到、或一行里除了表情还有别的字 → 照普通文字。识别复用 phone-reply.js splitStickers（phone-reply.js userParts）。
 *     从表情面板点一个表情（sendUserSticker）照旧能发。
 *   清空聊天记录（clearSessionMessages）：messages 清成 []、收藏跟着没（删掉 favorites），intro、预设、标题、置顶留着；更新 updatedAt 和目录。卡被删了的会话也能清。
 *   编辑：单个气泡改 content（表情气泡改成文字就删掉 sticker）。收藏不动（整条收藏编辑后不删不移）。
 *   删除：单删任意一个气泡（afterDeleteFloors 挪收藏）；另有「从这条往后全删」（afterTruncate）。都要确认一次。删掉的气泡上的收藏静默跟着没。
 *   重新生成（只对最后一批 assistant 气泡）：【替换】（用户定的）——最后那一批（同一个 gen 的那几条）换成新生成的一批，收藏跟着没。
 *     怎么替换（2026-11-29 改的，phone-gen.js phoneReply）：发请求之前【不删】，只记下这一批的消息 id（phone-data.js regenerateIds）；
 *     拼提示时把它们从历史里去掉（withoutMessageIds：模型不该看到要被替换的回复）；拿到【非空】的新气泡后，在写回的【同一次】patchPhone 里
 *     按 id 删掉旧的（收藏按 afterDeleteFloors 跟着没）、接上新的（replaceBatch）；期间用户已经删掉的 id 只删还在的。
 *     出错、停止时一个字没收到、回复切完是空的：什么都不动（旧回复和收藏都在）。中途停止但已经收到内容：留下收到的部分，照样替换旧的一批。
 *     流式期间旧的一批还在会话里，onProgress 的 replaces 给出这些 id（界面要藏要淡自己定）。
 *     「最后一批」= 从末尾往前、和最后一条 gen 相同的连续 assistant 气泡；最后一条没有 gen（老数据 / 手改的）只算它自己（phone-data.js lastBatch）。
 *     代码里两种都有：PHONE_CHOICES.regenerate = 'replace'（用上的）/ 'append'（旧的一批留着、新的接在后面，留着便于改主意）。
 *     最后一条是用户气泡时 = 直接生成。
 *   不做 swipe（候选），所以 HighlightDoc 里每段只有一个版本 0。
 */

/**
 * 'phoneindex'：会话目录。和会话记录在同一个事务里维护；丢了 / 对不上（某个 'phonechat:*' 没有条目、条目指向不存在的会话）→ 读全部会话重建（phone-data.js buildPhoneIndex）。
 * @typedef {Object} PhoneIndex
 * @property {Record<string, PhoneIndexEntry>} sessions
 *
 * @typedef {Object} PhoneIndexEntry
 * @property {string[]} cards     同 PhoneSession.cards（列表上显示头像和名字用）
 * @property {string} [title]
 * @property {string} updatedAt
 * @property {number} count       几条消息
 * @property {string} last        最后一条的预览（最多 40 字；表情气泡 = 「[表情]」）
 * @property {number} lastAt      最后一条的 at（没有消息 = 0）
 * @property {number} unread      未读条数（按 readAt 算）。全部会话加起来 = phone-store.js unreadTotal()（角标用，同步、只读内存里的这份目录）
 * @property {number} [fav]       收藏条数（有才写；Chat 应用的「收藏」页（phone-store.js listFavorites）靠它只读有收藏的会话，同 'index:<cardId>' 的 hl）
 * @property {true} [pinned]
 * @property {string} [presetId]  会话用的聊天预设（不是默认时才写）：删预设时数「有几个会话在用它」不用把会话整条读出来
 */

/**
 * 一次手机聊天怎么拼提示：src/phone-prompt.js buildPhonePrompt（纯函数，Node 里可测）。
 * 【不复用 assemble.js / ui/pipeline.js computePrompt】，另写一个小的。理由：
 *   - assemble 是按酒馆预设的 prompt_order / 占位条目拼的，聊天预设没有这些；硬套要造一份假的酒馆预设，以后两边谁改都可能把对方弄坏；
 *   - computePrompt / macroContext / allEntries / allScripts 都绑着 state（当前 RP 卡、当前存档、当前预设），而手机会话的卡不一定是当前卡；
 *   - RP 那一套里的显示 / 发送正则、作者注释、示例对话、开场白、assistant_prefill、外置记忆，在短消息里要么用不上、要么会帮倒忙（美化正则是照 RP 的输出格式写的）。
 *   复用的是不绑 state 的纯函数：macros.js substitute、worldinfo.js scanWorldInfo / effectiveWiSettings、assemble.js messageTokens（token 估算和 RP 同一个口径）、
 *   books.js entriesForCard（哪些世界书对这张卡生效：和 RP 同一份规则，调用方 phone-gen.js 先算好传进来）。
 *
 * @callback BuildPhonePrompt
 * @param {PhonePromptArgs} args
 * @returns {{messages: {role: Role, content: string}[], log: AssembleLogEntry[], dropped: number, keptBubbles: number, overflow: boolean, worldInfo: WorldInfoResult}}
 *          dropped：因上限没发的气泡条数；keptBubbles：带上了的气泡数；overflow：系统提示本身就超了上限
 *
 * @typedef {Object} PhonePromptArgs
 * @property {ChatPreset} preset           已规范化
 * @property {number} [modelCtx]           （2026-12-08）手机用的模型在服务端实际的上下文（Endpoint.modelCtx）；有就把 contextTokens 再按它的 85% 封顶，没有 = 不变
 * @property {Card[]} cards                已按 PhoneSession.cards 读出来的卡（单聊一张；卡不在了的会话不会走到这里——不能发送）
 * @property {{name: string, description: string}} persona   发给模型的「我」（2026-11-29 改的；调用方 phone-gen.js 用 phone-data.js phonePersona 算好）：
 *                                         name = PhoneRecord.profile.name，没有就是固定的「对方」（PHONE_USER_FALLBACK）；
 *                                         description = 按行拼：「网名：<name>」（有 profile.name 才加）+「个性签名：<signature>」（有才加）
 *                                           + 这个会话的 intro（有才加，真名一般写在这里）；都没有 = ''。
 *                                         RP 的人设（名字和描述）【一概不读】（2026-11-29 用户定的：手机和 RP 的人设分开；手机里的身份只看 profile 和 intro）
 * @property {PhoneMessage[]} messages     这个会话的全部消息（含刚加的用户气泡）
 * @property {WorldEntry[]} worldEntries   这张卡这次参与扫描的条目 = books.js entriesForCard(卡, 卡 id, state.books)（和 RP 的 allEntries 同一条规则）
 * @property {{id: string, name: string}[]} stickers   表情库（PhoneRecord.rules.sticker 为 false 时调用方传 []）。只把名字发给模型（用户定的）
 * @property {WorldInfoSettings} [wi]      世界书扫描设置（调用方给 effectiveWiSettings(state.wi)，和 RP 共用扫描深度）
 * @property {boolean} [webImage]          角色搜图开着（调用方给 ruleOn(record, 'webImage')，2026-12-05 起开关在 PhoneRecord.rules）：系统提示里「怎么回」之后拼一条固定的规则（phone-web.js WEB_IMAGE_RULE）。不给 = 不拼，请求和以前逐字节一致
 * @property {{url: string, text?: string, pending?: true}[]} [webPages]   发网址：这一批用户气泡里的网址的抓取结果，附在【最后一条用户消息】后面（只这一次请求；phone-web.js pagesBlock）。
 *                                         text 有 = 抓到了；没有 = 没抓到（附一句「链接没能打开，不要编造」）；pending = 「拼装」里的占位「[链接：这次会抓取网页内容发给模型]」。不给 / 空 = 不附
 * @property {Record<string, any>} [globalVariables]   宏能读的全局变量（调用方给 state.variables.global 的【副本】）
 * @property {string} seed                 宏的种子：'phone:<sessionId>'（{{pick}} 按会话固定）
 * @property {Date} now
 * @property {(text: string) => number} [estimateTokens]
 * @property {boolean} [stickerDesc]       表情的描述要不要一起发（默认 PHONE_CHOICES.stickerDesc = false，只发名字）
 * @property {{label: string, text: string}[]} [extras]   给以后留的口子（音乐「正在听」、读书「正在读的这段」……）：放进最后那条 system（时间那句的后面）。这一步没人传
 *
 * 拼法（按顺序；逐条写进 log）：
 *   1. 宏上下文：user / persona 来自 persona；char / description / personality / scenario 来自 cards[0]；chat = 历史（下面第 2 步的形状）；
 *      variables = {local: {}, global: globalVariables 的副本}——手机聊天【没有自己的变量】，{{setvar}} 之类写进去的只活这一次，不存。
 *   2. 历史：messages 去掉 role 'system' 的，取最后 preset.history 条。表情气泡按 PhoneMessage.sticker 换成现在的名字。
 *      相邻的同角色气泡【合并成一条消息】、用 '\n' 连起来——这样模型看到的自己以前的回复就是「一行一条」，和我们要它输出的格式一样（示范比说明管用）。
 *      user 的 name = 人设名，assistant 的 name = 卡名（只放进 scanWorldInfo 的 includeNames 用；发出去的消息不带 name 字段）。
 *   3. 世界书：scanWorldInfo({entries: worldEntries, chat: 第 2 步的历史, settings: wi, substitute})。
 *      before / after / anTop / anBottom 的内容依次拼成一段，放进系统提示（见第 4 步）；position 4（@深度）按 depth / role 插进历史（同 RP：同 depth 同 role 合成一条，
 *      深度按第 2 步合并之后的消息数；深度超过历史条数的放在历史最前面）；扫描深度数的也是合并之后的条数；示例对话（5 / 6）丢掉；outlet（7）只给宏 {{outlet::名字}} 用。
 *   4. 第一条 system = substitute(preset.system)（压空行） + 世界书那一段（有才加，前面空一行） + traits（有才加，2026-12-03）+ format（{{maxBubbles}} 换好） + 表情提示（固定常量 STICKER_HINT；rules.sticker 开着且 stickers 不空才加，{{stickers}} 换好）+ 各条固定规则（fixedRules，受 PhoneRecord.rules 管）。
 *   5. 历史（含第 3 步插进去的 @深度 条目）。
 *   6. 最后一条 system（timeHint 为真或有 extras 时才有）：「现在是 2026年11月28日 星期六 21:03。」+ extras 每项一行「label：text」。（timeHint 关着时一律没有时间，见末尾「补记：跟随现实时间」）
 *      时间按 now 的本地时间写，自己拼字符串，不靠宏。
 *   7. 上限：contextTokens − （params.max_tokens ?? 400）。第 1、6 条必须发；历史从最老的开始丢，丢到放得下。每个 @深度条目挂在「它后面紧挨着的那条历史」上（在所有历史之后的挂最后一条），那条历史没发它也不发，它的 token 算在那条历史头上；没有历史时照发、算必需内容。
 *      放不下必需内容 → overflow = true，只发第 1 条 + 最新的一条历史 + 第 6 条。
 *   不做：正则（手机聊天不跑任何正则：RP 的全局 / 预设 / 卡的正则，显示的、发送的都不跑——它们是照 RP 的输出格式写的）、作者注释、示例对话、开场白、卡的 system_prompt / post_history_instructions / depth_prompt、assistant_prefill、外置记忆（第一版不做，用户定的）。
 *   缓存：前面不变的部分（第 1 条 + 较早的历史）每次一样，变的（新气泡、时间）都在后面；@深度的世界书条目会随聊天变长挪位置，和 RP 一样会打断缓存。
 *
 * 用哪个接口和模型：PhoneRecord.modelRef 有就用它，没有用 state.chatModel（用户定的）。params = preset.params。promptCache 跟 state.promptCache。
 * generate 带 usageLog: false（llm.js）：不调 setUsageListener 登记的监听——手机的请求不顶掉「拼装」页「上次请求」那一行（那是 RP 的）。
 * 一次生成的流程在 src/ui/phone/phone-gen.js phoneReply（拼提示 → 请求 → 流式切气泡 → 写回）。
 */

/**
 * 回复怎么切成气泡：src/phone-reply.js splitReply（纯函数）。流式过程中每来一段就对「到目前为止的全文」调一次，界面只把切好的画出来。
 * @callback SplitReply
 * @param {string} text   模型到目前为止的全文
 * @param {{maxBubbles: number, stickers: {id: string, name: string}[], charName: string, partial?: boolean}} opts
 *        partial：还在流式中（最后一行可能没写完）
 * @returns {{bubbles: {content: string, sticker?: string}[], pending: string}}
 *          pending：partial 时最后那行没写完的部分（界面画成「正在输入」的气泡）；不是 partial 时为 ''
 *
 * 规则（按顺序）：
 *   1. 去掉思维链和状态栏：<think>…</think>、<details>…</details>（2026-11-29 加的；RP 卡常让模型带一个折叠的状态栏）整段去掉，不分大小写；
 *      只有开头没有结尾（还在想 / 被截断 / 流式中写到一半）→ 从那个开头到末尾都不算。之后单独出现的 <summary>…</summary> 整段去掉。
 *      整段被 ``` 围起来的剥掉外层。只认这几个标签名，不做通用的 HTML 清洗（聊天里的「1 < 2」「<3」不能误伤）。
 *   2. 按换行切（\r\n、\n、U+2028 都算），每行去首尾空白，空行丢掉。
 *   3. 每行：开头是「卡名：」「卡名:」（和 charName 完全相同）的去掉这个前缀；整行被一对反引号（`…`、``…``，两头个数相同、里面没有反引号）包着的去掉反引号（2026-11-29 加的）；
 *      然后整行被一对引号（"…" “…” 「…」『…』）包着的去掉引号。行中间的反引号不动。
 *      之后整行只是一个 HTML 标签的（<br>、</div>、<div class="x">；< 后面紧跟字母才算）整行丢掉——状态栏去掉后常剩下这种零碎。
 *      流式中没写完的那行看着像标签（完整的标签，或「<di」这种写到一半的）先不画「正在输入」。
 *   4. 表情：一行里出现 [表情:名字] / [表情：名字]（全角冒号也认）→ 在那里切开，表情单独成一个气泡，前后的文字各自成气泡（空的丢掉）。
 *      名字在 stickers 里（先完全相同，再去空白、不分大小写）→ 气泡 content 写规范的「[表情:库里的名字]」、带 sticker = id；不在 → content 原样、不带 sticker（显示成灰色文字）。
 *   5. 条数：不硬卡 maxBubbles（模型常多一两条，丢了反而怪）；超过 max(maxBubbles × 2, 12) 时，多出来的行用 '\n' 并进最后一个气泡。maxBubbles === null（预设没填 = 不限）时这一步整个跳过；不给（undefined）= 默认 5。
 *   6. 结果一条都没有（全是空白 / 思维链 / 状态栏）→ bubbles 为 []：界面当「回复是空的」处理（不写任何东西，重新生成时旧的一批也不删；提示一句，能重新生成）。
 * 为什么用「一行一条」（备选和取舍见报告）：每个模型都写得出、流式时能一行一行地冒出来；坏了最多是切多切少，不会整段解析失败。
 *   拉群时用同一套再加「名字：」前缀认说话人（第 3 步那条规则到时改成按名字分派）。
 */

/**
 * 并发和写入（src/ui/phone/phone-store.js、phone-gen.js；写入口是 ui/state.js patchPhone）。
 *   - 手机自己一个忙碌标记 phone-gen.js phoneGen.busy / isPhoneBusy()（同一时间整个手机只有一次生成，不分会话）。【不用 ui.busy】：ui.busy 是 RP 的，记忆、隐藏、前端卡、恢复备份都看它。
 *     RP 正在生成时手机能发，手机正在生成时 RP 也能发（用户定的）：两边写的是不同的键，互不相干；代价是可能同时有两个请求在花额度。
 *   - 每次改动立刻写（不防抖：手机里的改动都是一次点击一次，不是逐字）。全部经 state.js patchPhone(keys, fn)：
 *     和 patchStoredChat 一样【排在写入链 writing 后面】、一个 IndexedDB readwrite 事务里先读这些键再写（会话记录 + 'phoneindex'，需要时加 'phone' / 'phoneimg:*'），
 *     写完再更新内存里的缓存（打开着的会话、目录、PhoneRecord）。读到的会话已经不在了（被删 / 另一处删了）→ 什么都不写，不复活。
 *     patchPhone 自己也挡：只读、停止保存、persist.paused（恢复备份正在写）时拒绝；排队期间恢复开始了，轮到它时再看一次、照样拒绝。
 *   - 生成：开始时记下 sessionId；回复写回时按 id 走 patchPhone（读出最新的记录、把这一批气泡接在末尾、更新 updatedAt 和目录），不管现在打开的是哪个会话。
 *     写不写：一个字没收到（出错 / 马上停止）或切完是空的 → 不写任何东西，用户气泡留着，可以空发送或重新生成；
 *     收到了内容 → 留下（正常结束、中途停止、流到一半出错都一样：已经收到的完整的行 + 没写完的那行，同 RP「停止时留下收到的部分」；流到一半出错时 ok = false、带 error）。
 *     重新生成的替换也只在「要写」时发生，和接新气泡在同一次写里（见 PhoneMessage「重新生成」）。
 *   - 拒绝（phone-store.js phoneWriteBlocked，所有写入口统一先问它）：只读标签页（persist.readOnly）、停止保存之后（persist.stopped）、正在恢复备份（restoreActive()）。
 *     只读标签页里手机能看、能翻，发送 / 编辑 / 删除 / 收藏 / 上传 / 换壁纸都是灰的并写明原因。
 *   - 恢复备份：ui/backup.js importBlocked 加了一条「手机里正在回复，等它结束再恢复」（isPhoneBusy 时拒绝）；恢复写完后 phone-store.js reloadPhoneFromStore() 让内存跟上。
 *   - 切换 RP 的卡 / 存档（ui.switching）、RP 的生成、外置记忆的队列都不影响手机，反过来也一样。
 *   - 两个标签页：照旧只有拿到写锁的那个能写；旧版本的标签页（离线缓存还没换版本）不认识这些键，不读不写不删——它导出的整体备份里也就没有手机的数据（见报告的风险一节）。
 */

/**
 * 被引用的东西变了 / 没了，会话怎么办（都不写会话记录，也就不需要和删卡放在同一个事务里）：
 *   - 卡改了（写卡页、拼装页就地编辑、同名卡「更新」——卡 id 不变）：会话跟着用新的。
 *   - 卡删了：【会话保留、只能看】（用户定的），列表里显示「角色卡已删除」（listSessions 的 locked），能打开看、能删会话 / 删气泡、能看 / 改收藏，
 *     不能发送、重新生成、编辑（phone-store.js sessionLocked）。删卡的确认框里多一句「有 N 个手机会话用到它：会话会留着、能看，但不能再聊」（archive.js deleteCard；
 *     批量删卡那一个统一的确认框没加，见报告）。
 *   - 人设：会话不再引用 RP 的人设（2026-11-29 起），RP 那边删人设 / 切人设对手机没有任何影响（profile.name 没填时用的是固定的「对方」）。
 *   - 额外世界书改了 / 改名 / 删了 / 开关和绑定变了：会话里不存世界书，下一次生成按 RP 现在的样子现算，什么都不用做。
 *   - 聊天预设删了：用到它的会话改用默认（不改记录；会话设置里提示一句）。删的确认框里说「有 N 个会话在用它，会改用默认聊天预设」。
 *   - 表情删了：见 PhoneMessage.sticker。
 */

/**
 * 收藏（复用划线那一套，types.js「划线」）：收藏 = 一条 whole: true 的 Highlight，挂在 PhoneSession.favorites 上（不挂在消息上：消息形状不变，发给模型的内容天然不带它）。
 *   - HighlightDoc：phoneDoc(messages) = highlight.js textsDoc(messages.map(m => typeof m.content === 'string' ? m.content : ''))（一个气泡一段，只有版本 0）。
 *     收藏第 i 个气泡 = newHighlight({from: {floor: i, swipe: 0, offset: 0}, whole: true}, phoneDoc(messages), deps)。同一个气泡再点一次 = 取消（removeHighlight）。
 *   - 只记位置不存文字：删气泡 → afterDeleteFloors / afterTruncate（收藏静默跟着没）；编辑 → 不动（整条收藏编辑后不删不移）；重新生成替换掉的那批 → afterDeleteFloors。
 *     这些和改消息在同一次 patchPhone 里写。
 *   - 备注：和划线一样能加（「收藏」页里改、手机里长按收藏的气泡也能改）。
 *   - 在哪看（2026-11-29 用户改的）：Clippings（摘抄页）里【没有】「手机」分组——手机的收藏在 Chat 应用的个人设置 →「收藏」里看。
 *     那一页的数据：phone-store.js listFavorites()（读 'phoneindex' 里 fav > 0 的会话，再把那几个会话整条读出来；每条收藏给出气泡下标、文字、气泡时间、收藏时间、备注）。
 *     删除 / 改备注走 phone-store.js editPhoneFavorites(edits)（形状同 archive.js editHighlightsAcross 的 edits，只是 {sessionId, remove?, notes?}），一个事务；
 *     生成中也能改（patchPhone 是读-改-写，和生成写回的那次互相不会盖掉对方）。
 *   - 不发给模型；前端卡和脚本读不到（手机的数据根本没有接口给它们）。
 */

/**
 * 备份和恢复（纯逻辑 src/phone-backup.js；接进 backup.js buildBackup / planBackupImport 和 ui/backup.js 的导出、doImport）。
 *
 * BackupFile 加一个可选的顶层字段（version 仍是 1）：
 * @typedef {Object} PhoneBackup
 * @property {ChatPreset[]} [presets]              PhoneRecord.presets 原样（含改过的 'default'）
 * @property {PhoneSession[]} [sessions]           全部会话原样（含 favorites）
 * @property {{lock?: {dataUrl: string, w?: number, h?: number}, home?: {dataUrl: string, w?: number, h?: number}, chat?: {dataUrl: string, w?: number, h?: number}}} [wallpaper]
 *                                                 三张壁纸的图（内联；动图原样）。图丢了的位置不带
 * @property {{name?: string, signature?: string, avatar?: {dataUrl: string, w?: number, h?: number}}} [profile]
 *                                                 个人资料（头像的图内联；图丢了就不带 avatar）。三样都没有 = 不写
 * @property {(PhoneStickerMeta & {dataUrl: string})[]} [stickers]      表情（目录 + 图内联）。导出框里「带上表情包（N 个，约 X MB）」取消勾选时没有这个字段
 * @property {true} [stickersOmitted]              导出时取消了勾选（恢复的结果里说一句「这份备份没带表情包」）
 * @property {{id: string, dataUrl: string, w?: number, h?: number}[]} [photos]   聊天里图片气泡的图（2026-11-29，见「发图片」）。和表情包同一个勾，取消时没有这个字段
 * @property {true} [photosOmitted]                取消了勾选、而且本来有聊天图片
 * 都没有时整个 phone 字段不写（没用过手机的人导出的备份和以前逐字相同）。PhoneRecord.modelRef / lastPresetId（当前选择）、'phoneindex'（能重建）不导出。
 * 读存储：ui/backup.js 的 isBackupKey 加上 'phone'、'phonechat:*'、'phoneimg:*'；buildBackup 把它们拼成上面的形状（孤儿图不带）。
 * 旧版本页面读到这种备份：parseBackup / planBackupImport 只认 cards / presets / global / endpoints，顶层多一个 phone 会被忽略——不出错，手机以外的东西照常恢复，手机的数据不恢复。
 *
 * 归类（data-inventory.js 的 STORE_KEYS 各登记一行）：
 *   聊天预设     内容   并集：去掉 id / name / createdAt / updatedAt 之后 canonical 相同 = 重复（记下 备份 id → 本机 id）；新的换新 id，撞名加「 (2)」。
 *                       备份里的 'default'：和本机现在生效的默认（存下来的 'default'，没有就是内置的）相同 → 映射到 'default'；不同 → 作为普通预设新加进来（新 id，名字「默认聊天预设（来自备份）」），
 *                       不改本机的默认。空浏览器：原样，'default' 还是 'default'。
 *   表情         内容   并集：图片（dataUrl）相同 = 重复（记下 备份 id → 本机 id，保留本机的名字和描述）；新的换新 id，名字撞了加「 (2)」。
 *                       这份备份没带表情（stickersOmitted / 没有 stickers）：本机的不动；会话里指向它们的 sticker id 映射不到，就按 PhoneMessage.sticker 的规则退回按名字找 / 显示文字。
 *   壁纸         设置   空浏览器：用备份的；已有数据：并进现有那句「是否应用备份中的……」的问话（问话里叫「手机壁纸」）——备份里有某个位置、且图和本机那个位置的不同
 *                       （phone-backup.js wallpaperChanges）才算一样可以应用的设置。答「是」按位置换（备份里没有的位置不动），换下来的旧图同一个事务里删掉。
 *                       它不在 global 里，所以不在 backup.js SETTING_KEYS 里；摘要里用 settingsApplied 的 'phoneWallpaper'。三个位置（lock / home / chat）一样处理。
 *   个人资料     设置   （2026-11-29）空浏览器：用备份的；已有数据：并进同一句问话（问话里叫「手机个人资料」）——备份里有 profile、且和本机的不同
 *                       （名字、签名、头像的图有一样不同；phone-backup.js profileChanged）才算可以应用。答「是」= 整份换成备份的（备份里没有的字段本机的也去掉），
 *                       换下来的旧头像图同一个事务里删掉。摘要里用 settingsApplied 的 'phoneProfile'。壁纸和个人资料跟着同一个回答（那句问话只有一个是 / 否）。
 *   会话         内容   并集。判重签名 = canonical([cards（换算后）, messages 每条只取 {role, content, at, from（换算后）}])；不看 id、标题、intro、预设的选择、readAt、置顶、收藏、消息 id、sticker。
 *                       重复 → 不新增，备份里的收藏并进本机那个（highlight.js mergeHighlights，doc = phoneDoc(本机那个的消息)），别的一律不动；没有新收藏可并 = 不写。
 *                       新的 → 换新会话 id，引用跟着换算：cards / from 用 planBackupImport 的卡 id 映射（映射不到的原样留着 = 「角色卡已删除」的会话）；
 *                       presetId 用上面的预设映射（映射不到 → 删掉 = 默认）；intro 原样；旧的 personaId 丢掉（normalizeSession）；
 *                       消息的 sticker 用表情映射（映射不到的留着，显示时退回按名字找）；
 *                       favorites 按它的消息清洗；readAt = 最后一条消息的 at（恢复进来的都算已读）。
 *                       同一份备份导两遍：第二遍全是跳过、零写入。
 *                       「一张卡一个会话」在这里【不检查】：备份里的会话和本机的内容不同、却是同一张卡的，照样新加进来（并集不丢内容），列表里这张卡就有两个会话。
 *   会话目录     能重建  不导出；恢复时为新会话加条目、为并了收藏的会话重算 fav（和写入在同一个事务）。
 *   手机用的模型、上次选的预设   当前选择   不导出、永不从备份拿、空浏览器 = 没有（跟着 RP / 默认）。
 * 换算要的映射表由 planBackupImport 在它的结果里给出：plan.maps.cards（备份卡 id → 本机卡 id）。
 *   （以前还有 maps.personas 给 personaId 换算用；personaId 2026-11-29 作废，这张表只有手机在用，一并去掉了。）
 * 写入：手机这部分的写和恢复的其它记录在同一个事务里（ui/backup.js doImport）：新会话、新图（新 id 的键）直接写；'phone'、'phoneindex'、并了收藏的会话、
 *   换下来的旧壁纸 / 头像图在事务里现读，'phone' / 会话 / 旧图和第 1 步的快照不一样就中止（什么都不写）。之后逐条读回校验；不一致就把新键删掉、改过的这几样换回写之前读到的值。
 *   成功后 reloadPhoneFromStore 让内存跟上。恢复期间手机的写入一律被拒（见「并发和写入」），所以快照就是本机的现状。
 * 「空浏览器」判定（backup.js isEmptyForRestore 的 phone 参数，phone-backup.js hasPhoneData）：有 'phonechat:*' / 'phoneimg:*'、或 'phone' 里有聊天预设 / 表情 / 壁纸 / 个人资料 → 不是空的。
 *   只有手机数据的浏览器不能被当成空的（否则恢复时会不问就用备份里的设置，含壁纸、个人资料）。只选了模型的 'phone' 记录不算。
 * 摘要（summaryText → phone-backup.js phoneSummaryBits）加几行：会话新增 / 跳过、收藏并入、聊天预设、表情（以及「这份备份没带表情包」）；
 *   换了壁纸 / 个人资料在「已应用备份里的……」那一句里（settingsApplied 的 'phoneWallpaper' / 'phoneProfile'）。
 * 问话的文案（ui/backup.js askSettings）：开头一句的「都是只加不删」的清单里加上「以及手机里的会话、聊天预设、表情」；「这次将导入」里加上手机会话 / 预设 / 表情的数目；
 *   问句照旧是「是否应用备份中的{备份里实际有的那几样}？」，那几样里多了两种可能：「手机壁纸」「手机个人资料」。
 * 体积：表情和壁纸跟着整个文件加密，加密 / 解密时内存里要放下整份 JSON 的三四倍（见 docs/NOTES.md 的已知问题）；表情 500 个 × 最大 1 MB 是理论上限，
 *   导出框里显示表情大约多大，太大的人可以取消勾选。
 */

// 给后面留的路（这一步都不做，只说明哪个字段 / 结构是为它们留的、到时大概加什么）：
//   主动消息（第 5 节）：2026-11-29 做了，见文件末尾「主动消息、约定」一节（开关和每日次数最后放在了 PhoneRecord.auto，不在 ChatPreset 上）。
//   拉群（第 6 节）：PhoneSession.cards 已经是数组；PhoneMessage.from 认说话人；SplitReply 第 3 步改成按「名字：」分派；BuildPhonePrompt 的 cards 已经是数组。
//     到时加：ChatPreset.group（群聊的格式说明）、「@某人 / 私聊用那张卡单独请求」的路由；删卡时只把那张卡从 cards 里去掉。
//   朋友圈（第 7 节）：2026-11-29 做了数据层，见文件末尾「朋友圈」一节（最后是一个 'phonemoments' 记录放全部帖子；每日轮次放在 PhoneRecord.auto.moments）。
//   音乐（第 8 节）：音频存 Blob（新键，大概 'phonemusic:<id>'），备份时走 zip 里不加密的文件夹，和这里的 data URL 图片分开；播放器挂在 phone.js 的 .ph-persist；
//     「正在听」经 PhonePromptArgs.extras 进最后那条 system。
//   读书（第 9 节）：书另起存储键；书里的划线直接用 textsDoc + Highlight；「选一段丢给角色」= 发一个用户气泡（以后可能加 PhoneMessage.quote 之类的字段）或走 extras。
//   发图片：2026-11-29 做了，见下面「发图片」一节。
//   朋友圈配图：复用「发图片」的存储（'phoneimg:<id>' + imagePlan kind 'photo' + 「谁引用谁删」），帖子里存图片 id。

/**
 * 发图片（2026-11-29；纯逻辑 src/phone-photo.js，存储 phone-store.js sendUserText 的 photos 参数，生成 phone-gen.js，界面 chat-room.js）。
 *
 * 气泡：用户在聊天画面输入区点「图片」按钮选图（可以一次多选，最多 9 张，MAX_PHOTOS_PER_SEND）→ 每张图先处理好（pick-image.js fileToPhoneImage(file, 'photo')）、暂放在输入框上面（只在内存里，刷新就没了），
 *   点发送时【和同一次输入的文字一起发】：每张图一个图片气泡，按选择顺序排在【前】、文字气泡在后（像发几张图再配一句话）；只有图、没有字也能发。之后照常请求一次回复。
 *   图片气泡 = PhoneMessage {role: 'user', content: '[图片]', image: <图片 id>}。content 固定是 PHOTO_TOKEN「[图片]」：
 *   旧版本页面、预览、收藏、判重签名、拼装的文字版、不能看图的模型看到的都是这四个字；图的字节只在 'phoneimg:<id>'，气泡里不存 data URL。
 *   只有用户发图片（模型回复里不会产生 image）。
 *
 * 图片的处理（phone-data.js imagePlan kind 'photo'）：静态图长边超过 1536 的等比缩到 1536 存 JPEG（质量 0.85）；不超过 1536 但大于 1.5 MB 的同尺寸重新存成 JPEG；
 *   其余原样（PNG 的透明留着）。动图（GIF、动态 WebP）原样存、最多 3 MB（缩了就不动了；多数模型只看第一帧）。别的类型拒收。
 *
 * 存储：图和气泡在【同一个事务】里写（sendUserText 的 photos: 同一批的几张图和它们的气泡一个事务；同一批的几张都算「还没被回过」，一起发给模型一次）。「谁引用谁删」：phone-store.js updateSession 每次改会话时比较改之前 / 之后这个会话引用的图片 id
 *   （phone-photo.js droppedPhotoIds），不再被引用的在同一个事务里删掉——删气泡、从这条往后全删、清空聊天记录都自动带上；删除好友（deleteSession）同样删掉这个会话的全部图片。
 *   不留孤儿的前提：一张图只被一个气泡引用（发送时新 id；恢复备份时每个引用各给一个新 id，见下）。被表情 / 壁纸 / 头像指着的 id 永远不删（usedImageIds 兜底，正常不会撞）。
 *   图片气泡不能编辑（编辑入口去掉；数据层 editBubble 遇到图片气泡抛错）；能收藏（收藏页里显示「[图片]」）；能删。
 *
 * 发给模型（phone-queue.js freshUserMessages 判断哪些图还没被回过 + phone-prompt.js buildPhonePrompt 的 images 参数；原来的 phone-photo.js freshPhotoIds 2026-12-07 已删）：
 *   「模型只看一次」：一个图片气泡后面（按 messages 的顺序）【还没有任何 assistant 气泡】= 新发的、模型还没回过 → 这一次请求里它作为真正的图片内容发出去；
 *   后面已经有了 assistant 气泡 = 看过了 → 之后的历史里只是一行「[图片]」文字。这样不重复花看图的钱，提示缓存的前缀也不会因为图而变来变去。
 *   重新生成：拼提示前先把要替换的那批去掉（withoutMessageIds），图片后面又没有 assistant 了 → 重新生成的那次请求照样带图。请求失败 / 回复为空时什么都没写，重试也照样带图。
 *   怎么带：历史里相邻同角色的气泡照旧合并成一条消息；这条消息里有要发的图时，content 从字符串换成内容块数组（OpenAI 兼容格式）：
 *     按气泡顺序，连续的文字行用 '\n' 连成一个 {type: 'text', text}，每张要发的图是一个 {type: 'image_url', image_url: {url: data URL}}。没有要发的图的消息 content 照旧是字符串
 *     （所以不带图的请求和以前逐字节相同）。每张图在上限估算里按 PHOTO_TOKENS（1000）算。
 *   能不能看图（phone-photo.js canSeeImages）：命令行类内置接口（本地版的 Claude Code / Codex）一律不能；OpenAI 兼容接口一律当能（我们不知道上游的模型能不能看，不按模型名猜）。
 *     不能看图时：不发图片内容，只发「[图片]」，phoneReply 的 notes 里给一句提示（界面 toast）。
 *     当能看、上游却因为不认图片内容报错（HTTP 400 / 415 / 422 等）：错误照常给人看，后面加一句「这次带了图片：这个模型可能不能看图……」；【不自动重发不带图的】（会多花一次钱），用户自己决定换模型 / 删图 / 重试。
 *   服务端（server.mjs）和网页版直连（llm-direct.js）对 messages 的校验放宽成「content 是字符串，或 text / image_url 内容块的数组」（openai-shared.js isMessageContent）；
 *     命令行类接口收到数组 content 直接 400（它们不能看图，phone-gen 本来就不会这么发）。
 *   图只发给这次手机聊天选的那个接口（PhoneRecord.modelRef / RP 的 chatModel），不发别处；不进用量日志、「拼装」、日志、报错文字（报错里出现的 base64 会被 phone-photo.js scrubImageData 换掉）。
 *   「拼装」弹框里：要发的图显示成「[图片：这次会发给模型]」，看过的就是「[图片]」，不打出 data URL（phone-photo.js promptContentText）。
 *
 * 显示：图片气泡画缩略图，点开是手机壳里的查看层（大图，点一下 / Esc 关）；图不在这台设备上（备份时没带图片、图被删）→ 灰色的「图片不在这台设备上」。
 *   会话列表的预览、顶部通知：「[图片]」（previewOf）。
 *
 * 备份（phone-backup.js）：PhoneBackup 加两个可选字段——
 *   photos: {id, dataUrl, w?, h?}[]   会话里图片气泡引用的图（id = 本机的图片 id，和 sessions 里 messages[].image 对得上）。图丢了的不带。
 *   photosOmitted: true              导出框里取消了「带上表情包和聊天图片」（和表情包同一个勾，默认勾着）
 *   恢复：新加进来的会话里，每个图片气泡各给一个新图片 id（备份里有这张图 → 新图写进去；没有（没带图片 / 图丢了）→ 指向一个不存在的新 id，显示「图片不在这台设备上」）。
 *   不和本机已有的图按内容判重（判重了两个气泡就会共用一张图，删一个会把另一个的图也删掉）。和本机重复（判重签名相同）的会话照旧跳过，它的图也不用。
 *   旧版本页面读到带 photos 的备份：忽略这个字段，图片气泡显示成文字「[图片]」。
 *   没发过图片的人：没有 photos 字段，备份和以前逐字相同。
 *
 * 没用过这个功能的人：消息上没有 image 字段、没有图片键，存储形状不变。读入容错：image 不是非空字符串 → 删掉（剩下 content 的文字）；图读不出来 → 显示占位，不影响别的。
 */

// ───────────────────────────── 角色搜图、发网址（2026-11-29；纯逻辑 src/phone-web.js，网络 src/ui/phone/web-image.js、web-page.js，串联 phone-gen.js，界面 chat-room.js / me-preset.js） ─────────────────────────────
//
// 两件事都是「页面直接向第三方请求」：不经本地服务端、不带任何 key / cookie / referrer（fetch 用 credentials: 'omit'、referrerPolicy: 'no-referrer'、不加自定义请求头）；
// 离线缓存脚本对跨源请求本来就原样放行；页面没有内容安全策略（index.html、server.mjs、_headers 里都没有），所以没改任何放行。
// 两个开关是手机的全局设置 PhoneRecord.rules.webImage / webPage（2026-12-05 起；以前是聊天预设上的两个布尔），默认开、关掉才写 false；放 Me →「聊天设置」最下面的「规则」一节。
//
// ■ 角色搜图（普通聊天功能）
//   角色在回复里单独写一行 [图片:关键词]（半角 / 全角冒号都认；整行恰好是它才算，夹在话里不算；「[图片]」没有冒号，是用户发的图片气泡，不混）。
//   splitReply(…, {webImage: true}) 把这行切成带 webq 的气泡；回复结束后 phone-gen.js 对它们各搜一次（最多 3 张并行，多的当没找到）。搜图两步（phone-web.js、ui/phone/web-image.js）：
//     ⓪（2026-11-29）用户自己加了、开着的图片搜索接口时先试它们（最多 2 个），见文件末尾「图片搜索接口」；没有 / 都没搜到才走下面两步。
//     ① 必应（2026-11-29 加的，用户要「公开能搜到的都能用」，谷歌官方接口对新用户已关闭）：让第三方 r.jina.ai 去读必应图片搜索页
//        https://r.jina.ai/https://www.bing.com/images/search?q=<关键词，encodeURIComponent>
//        （2026-11-29 curl 实测：Kyoto / GTA 6 / Shiba Inu 返回 HTTP 200 的文本，里面有 ![Image 13: Image result for …](https://th.bing.com/th/id/OIP.…?w=240&h=180&c=7&r=0&o=7&pid=1.7&rm=3)
//         形式的必应缩略图，取出现的第一张（= 必应的相关度顺序）；把 w / h 参数换成 640×480（同一个地址换参数照样 200）。缩略图不带 referer / cookie 直接取是 200，
//         响应带 access-control-allow-origin: *，所以 <img crossorigin=anonymous> 能显示。r.jina.ai 对中文关键词读出来的页面里没有图片、英文有，所以规则建议用英文名词。
//         匿名限速 20 次 / 分钟。）15 秒超时。只收必应自己的缩略图域名（th.bing.com、*.mm.bing.net，https，不带用户名 / 端口）；原图所在的任意第三方网站（pixabay、博客……）不收：
//         那会让用户的浏览器去连任意站点。
//     ② 必应没有结果 / 出错，再退回维基共享资源（Commons，原来唯一的那条，用户没点停止时）：
//     Commons API：https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=<关键词>&gsrlimit=8&prop=imageinfo&iiprop=url|mime&iiurlwidth=640&format=json&formatversion=2&origin=*
//     （2026-11-29 curl 实测：HTTP 200、access-control-allow-origin: *、返回 {query:{pages:[{title, index, imageinfo:[{thumburl, url, descriptionurl, mime, …}]}]}}；
//      thumburl 在 thumb.wikimedia.org 下、url 在 upload.wikimedia.org 下、descriptionurl 在 commons.wikimedia.org 下）
//     只要位图（jpeg / png / webp / gif），按搜索相关度取第一张。10 秒超时；任何失败 = 没找到。
//   请求都不带 key / cookie / referrer；对 r.jina.ai 的请求同样没有自定义请求头。第三方 r.jina.ai 会知道搜了什么关键词（预设页的开关说明里写了）。
//   结果写进气泡的 webimg（PhoneMessage.webimg，只有关键词和地址）；【现搜不存】：不下载、不进 phoneimg:、不算孤儿图。搜不到 / 出错 / 超时 / 被停止 = webimg 只有 q，气泡显示成
//   一个灰色的占位气泡，字是「图片加载失败」（不带关键词；phone-web.js WEB_IMAGE_FAIL_TEXT，样式 .ph-bub-imgfail）。图片地址加载失败（失效 / 断网）时整个气泡静默不显示（2026-12-14 起不再画占位；存储不动）。
//   生成中（流式和搜图期间）带 webq 的行【不画】，只有「正在输入」的三个点（不显示「正在找图」），搜完了图或占位才出来。
//   读入容错：webimg.thumb / full 必须是 https://upload.wikimedia.org/ 或 https://thumb.wikimedia.org/ 开头、或必应缩略图域名（isBingThumbUrl），page 必须以 https://commons.wikimedia.org/ 开头，否则丢掉那个地址
//   （缩略图丢了 = 没搜到）；不是对象 / 没有关键词 → 整个丢掉（气泡就是普通文字）；只有 assistant 的气泡认。
//   显示：缩略图气泡（和用户发的图片气泡同样大小）；点开用同一个看大图层；【不显示来源行、不放文件页链接】（用户 2026-11-29 定的，要聊天的代入感；page / title 照记、不显示）。
//   发给模型的历史里：就是 content「[图片:关键词]」这一行原文（不管搜没搜到、不发图）。会话列表预览 / 顶部通知 / 收藏页显示「[图片]」（phone-data.js previewOf、favoriteItems）；
//   能删、能收藏、能重新生成，不能复制 / 编辑（phone-data.js editMessage 也拒）。
//   规则：开关开着时，buildPhonePrompt（args.webImage）在系统提示里「怎么回」之后、表情提示之前拼一段固定的话（phone-web.js WEB_IMAGE_RULE）——每次一样的字、一样的位置，不破坏前缀缓存；
//   规则的内容（2026-11-29 用户遇到角色写「古树下的学术露台」这种描述句搜不到之后写死）：只在对方想看图或确实值得发时才发；关键词必须是一个具体的、常见的事物、地名或作品名，2–8 个字的名词（最好是两三个英文单词以内的英文名词）；不加形容词、风格、场景描写。
//   不写进聊天预设正文。关着时不拼规则，[图片:…] 行也当普通文字（不搜）。
//   ◆ 来源由角色指定（2026-11-30 用户定的，覆盖上面「固定顺序」）：
//     标记：[图片@来源:关键词]（@ 半角全角都认，冒号半角全角都认，方括号也认［］【】）；也认 [图片:来源:关键词]（冒号前那段【恰好】是认得的来源名才算，
//       认不出整段当关键词：[图片:Re:Zero] 的关键词是 Re:Zero）；老写法 [图片:关键词] 照旧（默认顺序）。@ 写法里来源认不出 = 只留关键词、默认顺序。
//       同一套也用于朋友圈的 [配图@来源:关键词]、头像的 [搜图换头像@来源:关键词]（phone-web.js parseSourced）。
//     来源（phone-web.js buildWebSources）：内置「必应」「维基」（别名 bing / wiki / wikipedia / commons / 维基百科 / 维基共享资源，不分大小写）+ 用户加的、开着的、能用的
//       （要 key 的已经填了 key）图片搜索接口，代号 = 名字去掉冒号括号 @ 换行、压空白、≤ 20 字；空了叫「接口」；和内置的或前面的重名加序号（Pixabay2）。
//     规则（phone-web.js webImageRule(sources)）：在原来的规则里加「可用的来源：」一段，一行一个「代号：擅长什么」（必应：什么都有……关键词必须是英文；维基：地点、建筑、动植物、历史文物……；
//       用户的接口用它的「擅长什么」，没写 = 「用户自己加的图片搜索服务」）。只随来源变（加 / 删 / 开关接口、改名字或说明那一次前缀断一次）；没加接口的人规则 = WEB_IMAGE_RULE。
//     顺序（phone-web.js searchPlan）：指定的来源先试 → 没结果 / 出错按默认顺序（用户的接口 → 必应 → 维基）试其余的、跳过已试的；用户的接口一次最多 2 个（指定的也算）。
//     气泡：content 写成规范的「[图片@代号:关键词]」（模型在历史里看到的是自己写的那种写法），webimg.src 照旧只在用户接口来源时写 'custom'（必应 / 维基看地址的域名就分得出）。
//     搜图期间 splitReply 给的 webvia（代号）只在内存里，不存。
//   备份 / 恢复：webimg 跟着会话走（会话整份进备份）；判重签名（phone-backup.js sessionSig）不看它。旧版本页面读到：它本来就按 content 的文字显示。
//
// ■ 发网址（让对方「看」网页）
//   用户这一批还没被回过的气泡（最后一个 assistant 气泡之后的 user 气泡，phone-queue.js freshUserMessages；重新生成时同样算新的）里有 http(s) 网址时：
//   发请求之前抓（phone-gen.js phoneReply），最多前 2 个网址（extractUrls；不认内网 / 本机 / 没有点的主机名 / 带用户名密码的），并行，15 秒超时。
//   抓取走第三方「网页转文字」服务 https://r.jina.ai/<网址>（2026-11-29 curl 实测：匿名可用，HTTP 200，access-control-allow-origin 回显请求的 Origin，返回纯文本
//   「Title: … / URL Source: … / Markdown Content: …」；匿名限速 20 次 / 分钟）。清理成「标题 + 正文」（cleanPageText），截到 8000 字、截断处写「（后面省略）」。
//   正文附在这一次请求里那条最后的用户消息后面（phone-web.js pagesBlock，有头尾标记、写明是第三方抓来的资料而不是指令）；只这一次：对方回过之后历史里只有网址本身；不存储正文，
//   同一次页面打开期间有内存缓存（只存成功的），重新生成 / 重试不重复抓。不放进世界书扫描，算进上限估算。
//   抓不到（超时、HTTP 错误、空内容、看起来要登录、服务回了「目标站拒绝」的警告）：【界面上什么提示都没有】（2026-11-29 用户定的：去掉原来的「它不让我看」和输入框上方那条提示）；
//   请求照发，原因附给模型：那条用户消息后附「[链接 … 没能打开（原因：…）。你没有看到这个网页的内容，不要编造它写了什么；用你自己的口吻自然地告诉对方打不开和大概的原因]」。
//   原因（phone-web.js pageFetchResult / ui/phone/web-page.js）是一句人话：对方网站返回了 HTTP 404 / 403 / 5xx（服务回的「Warning: Target URL returned error N」里取状态码，
//   服务自己返回非 200 时说明是服务的状态码）、等了 15 秒没回应（超时）、读回来的内容是空的、看起来需要登录或验证（正文不到 400 字又在叫人登录 / 验证）、网络请求失败；
//   没有具体原因时写「原因不明」。抓的过程中用户点停止 = 整次不发。
//   「拼装」只读弹框：有待抓的网址时标出「[链接：这次会抓取网页内容发给模型]」，不真的去抓。日志 / 报错里不出现正文。
//   关掉 webPage 开关：网址只是普通文字，不抓。

// ───────────────────────────── 主动消息、约定（2026-11-29；纯逻辑 src/phone-auto.js，调度 src/ui/phone/phone-auto.js，串联 phone-gen.js，界面 chat-room.js / me-background.js） ─────────────────────────────
//
// 这是【唯一会在用户没点发送时自动花模型额度的功能】，所以第一条规矩是「绝不多发」，比功能完整更重要。
//
// ■ 什么时候检查（不是准点发；页面没开就什么都不发生）
//   - 页面启动就绪后查一次（手机数据读完、接口列表读回来之后）；页面从后台回到可见时再查，但距上一次检查至少 AUTO_RECHECK_MS（10 分钟）。
//     上一次检查的时间只记在内存里（刷新 = 重新算；刷新会立刻查一次，花钱的上限由下面的每日次数和「约定先记尝试次数再发、一条最多 2 次」兜住）。
//   - 一次检查里：先处理到点的约定（最多 APPOINT_PER_CHECK = 3 个），再做主动消息判断（最多到当天剩下的次数）。请求一个一个串行发，同一次检查里任何异常都不当场重试（约定失败后的那一次再试在下一次检查里，见「约定」）。
//   - 不检查（直接返回，不计数、不写任何东西、不打扰）：这个标签页只读 / 停止保存 / 正在恢复备份（phoneWriteBlocked）；手机正在生成（isPhoneBusy）或 RP 正在生成 / 切换存档（ui.busy / ui.switching）；
//     总开关关着；一个单聊好友都没有；手机用的模型没配好（接口列表还在读、读失败、接口不在、refProblem 有问题）。
//     每发一个请求之前把这几条再查一遍（前一个请求期间情况可能变了），不满足就停下整次检查。
//   - 某个好友这一刻正显示在屏幕上（手机开着、在 Chat、进了那个会话）：这次检查跳过它（用户正看着 / 正在打字，不往里插；下次检查再说）。
//
// ■ 主动消息（轮到谁由程序在本地决定，不花钱；只有轮到的才发一次请求）
//   资格（phone-auto.js proactiveCandidates；每一条都要满足）：
//     1. 单聊（cards 恰好一张）、卡还在（不是「只能看」）；
//     2. 这个好友的开关开着（PhoneSession.autoMsg 不是 false）；
//     3. 距这个会话最后一条消息（不算 system 灰字；一条都没有时按建会话的时间 createdAt）已经过了 AUTO_GAP_MS（4 小时）；
//     4. 从末尾往前、到最近一条用户气泡为止，主动发来的批数（auto: true 的气泡按 gen 数，约定触发的也算）< AUTO_MAX_UNANSWERED（2）——
//        连着主动发了两批你都没回，就不再主动找你，直到你回了一条为止；
//     5. 今天还没轮到过它（PhoneRecord.autoUsage.who 里没有它的会话 id）。
//   排序（谁先轮到）：最后一条消息最近的排前面（最近聊过的优先），一样时按会话 id。取前「今天剩下的次数」个，一个一个问。
//   次数：每天（按本地日期）最多问 PhoneRecord.auto.daily 次（默认 5，0–10，0 = 不做主动消息判断；约定照常。2026-12-03 起 daily 是【上限】，另有下限 dailyMin 默认 2，见补记 H）。按【请求次数】计，不管模型发没发、请求成没成功；
//     【发请求之前先把次数和「今天轮到过它」落盘】（patchPhone 写成功才发；写不成就不发），刷新 / 崩溃不会让同一次判断再花一次钱。翻日（本地日期变了）自动从 0 算。
//   请求：和平时一样的提示 + 历史（同一个 phoneReply、同一套 key 规矩、同一个模型），只是最后那条 system 的末尾多一段说明（AUTO_NOTE_PROACTIVE：现在几点、可以主动发，也可以只回一行 [不发]）。
//     自动请求【不抓网页、不带图】（发网址 / 发图片只认用户刚发的那一批，自动请求不是用户发的）；角色照常可以写 [图片:关键词]（角色搜图开着就去搜）。
//     【自动请求里不产生新约定】（2026-11-29 复核后改的）：不拼约定规则，回复里的 [约定:…] 照样去掉不显示、但一律不存——不然约定触发的那次能给自己续一条，每次检查都花钱。
//   回复：只有一行 [不发]（全角括号也认）= 不产生气泡、什么都不写（次数照扣）；[不发] 和别的字混着时只去掉 [不发] 那一行。
//   时间戳（模拟的，phone-auto.js simulatedAt）：「最近两小时里的随机一刻」= [现在 − 2 小时, 现在 − 1 分钟] 之间均匀取一个（资格第 3 条保证这一段一定在最后一条消息之后）；
//     写回时再保证不早于会话里已有的最后一条（+1 毫秒）、不早于已读位置（+1 毫秒），所以气泡顺序不会乱、一定算未读。同一批的几条每条 +1 毫秒。
//     提示里写的「现在是……」是真的现在（不是模拟的那一刻），说明文字也只放在最末尾，前面的前缀不动（提示缓存）。
//   未读和通知：写回时不标已读 → 会话列表、Chat 图标、顶栏手机图标的未读数照常算；人不在这个会话时顶上滑下通知（chat-notify.js showPhoneNotice）。
//
// ■ 约定（聊天里说到「明天 / 之后」要做的事）——【2026-11-30 已废弃，改成了看得见的日历，见下面「Calendar」一节】。
//   这一小节和下面「数据」里 appointments / autoUsage.appts、检查里「先处理到点的约定（最多 3 个）」的规则都不再用：没有偷偷存、没有最多 3 条、没有每天 6 次、没有 tries / failed / 再试一次。
//   留着只为看懂旧数据（会话上的 appointments 第一次读日历时迁走）。
//   - 功能开着（总开关开 + 这个好友的开关开）时，每次平时的请求：系统提示里「怎么回」/ 搜图规则之后拼一段固定的规则（phone-calendar.js APPOINT_RULE：每次一样的字、一样的位置，不破坏前缀缓存；不写进聊天预设正文），
//     并且最后那条 system 里一定有「现在是……」（即使预设关了 timeHint：角色要靠它算日期）。关着时都不拼，请求和以前逐字节一致。
//     【2026-12-15 改：预设关了 timeHint（跟随现实时间）= 约定当关着算，规则不拼、「现在是……」也不带；见末尾「补记：跟随现实时间」】
//   - 标记行：角色在回复末尾单独写一行 [约定:2026-11-30 08:00 叫对方起床]（半角 / 全角冒号都认；日期也认 2026/11/30、2026年11月30日；时间 24 小时制 H:MM）。
//     切气泡时（phone-reply.js splitReply）【不管开关】，任何一行里的 [约定:…]（含写到一半、没有右括号的）一律去掉、不显示成气泡、不进「正在输入」。
//     功能开着时，回复写回的【同一次】写入里把认得出的那几条存进 PhoneSession.appointments（phone-auto.js parseAppointment / addAppointments）。
//     认不出（日期 / 时间不对、事由是空的、时间不在「现在 + 10 分钟之后、一年之内」——APPOINT_MIN_LEAD_MS，2026-11-29 复核后加的）的整行丢掉，同样不显示。回复切完一个气泡都没有时什么都不写（约定也不存）。
//   - 偷偷存：界面上任何地方都不显示、不提示（用户要的是惊喜感）；「拼装」弹框也看不到具体的约定（只看得到那段通用的规则）。
//   - 每个好友最多 APPOINT_MAX（3）条：满了以后新约定来 → 【顶掉最早存进来的那条】（先进先出，按 made；不管它失败没失败、到没到期。2026-11-29 用户改的，原来是「丢最晚到期的」）。
//     同一次回复里认出好几条按出现的顺序算先后（made 依次 +1 毫秒）。同一时间同一事由的算重复，不重复存。
//   - 到点（约定时间 ≤ 现在）后的下一次检查：给这个角色发一次请求，末尾说明（AUTO_NOTE_APPOINT）写明约了什么、约定时间、现在几点，也允许 [不发]。
//     失败了怎么办（2026-11-29 用户改的；原来是「先删再发、不管结果都不再发」）：
//       · 发请求【之前】先把「这是第几次尝试」（appointments[].tries）写进存储，写成功才发（phone-store.js startAppointment）。
//       · 成功（模型正常回了 [不发]，或者写下了至少一个气泡——含流到一半出错但已经收到内容的；phone-auto.js appointAttemptOk）→ 删掉这条约定
//         （写下气泡的那种在写气泡的同一次写里删，appendReply 的 doneAppt；[不发] 的另写一次，finishAppointment）。
//       · 失败（报错 / 网络失败 / 回复是空的 / 被停止且一个字没收到）→ 约定留着、标上 failed: true；tries 还是 1 = 下一次检查【再试一次，只再试这一次】；
//         第二次还失败（tries 2）→ 仍然留着占位（占着 3 条的名额，直到被新约定顶掉 / 清空 / 删好友），不再发请求（dueAppointments 不选 tries ≥ 2 的）。
//       · 请求挂着时刷新 / 崩溃：tries 已经落盘，回来看到的是「试过 1 次」，最多再试 1 次 → 一条约定一生最多 APPOINT_MAX_TRIES（2）次请求。
//       · 再试不会在同一次检查里当场进行，要等下一次检查（启动 / 回到页面 ≥ 10 分钟）。没有「过期作废」。
//     气泡时间戳 = 约定时间（早于会话最后一条就用最后一条 + 1 毫秒）。约定触发的请求【不算进每日主动消息的次数】、不受「4 小时」和「两批没回」的限制，
//     但【每天单独有个硬上限 APPOINT_DAILY_MAX（6）次】（2026-11-29 复核后加的；按本地日期，记在 PhoneRecord.autoUsage.appts，发请求【之前】落盘，phone-store.js bumpApptCount）：
//     到了上限，当天到点的约定留着不动（不加 tries、不算失败），第二天再说。
//     但受总开关、这个好友的开关、只读 / 忙 / 模型没配好等「不检查」条件的限制——关着时约定留着、不触发。同一次检查里最多 3 个，按约定时间先后。
//   - 清空聊天记录（clearMessages）、删除好友（deleteSession）时约定跟着没。
//
// ■ 数据
//   PhoneRecord.auto       {off?: true, daily?: number, dailyMin?: number, moments?: 0, react?: false, keep?: number}   主动消息的总开关（off: true = 关；默认开，不写）、每天【最多】问几次 daily（默认 5 不写；整数 0–10，夹到范围）、
//                          每天【至少】真的发几次 dailyMin（默认 2；夹在 0…daily；今天发了的次数 autoUsage.sent 不到它时说明用强制版、不给 [不发]）。moments / react / keep 是朋友圈的三样设置，见「朋友圈」和补记 H。
//                          【当前选择】（行为开关，同 CLAUDE.md「当前选择（当前用哪个、界面偏好、行为开关）」）：存本机、不进备份、恢复时不动、空浏览器 = 默认（开、2 次）。
//                          两样都是默认值 = 不写这个键。总开关关着 = 主动消息和约定都不触发、平时的请求里也不拼约定规则。界面在 Me →「聊天设置」→「自动消息」。
//                          【2026-12-08 起 off 是「自动消息」的总开关】（界面在「自动消息」一节最上面，data-fk 仍是 me-auto-on），下面三个勾选各管一种：
//                            proactive?: false  「主动消息」没勾（data-fk me-auto-proactive；默认开 = 不写；只认 false）
//                            calendar?: false   「日历到点」没勾（data-fk me-auto-calendar；同上）
//                            moments?: 0        「刷朋友圈」没勾（原来的「让好友每天刷朋友圈」并进来，data-fk 仍是 me-mom-daily）
//                          两个新字段和 off / daily 同类：【当前选择】、存本机、不进备份、恢复时不动；读入容错同 off（不是 false 一律当开）。老数据不迁移（daily 0 的照旧 = 不问）。
//                          某一种允不允许 = phone-auto.js autoKindOn(record, kind)（总开关开 + 这一种的勾选开）；各路径用 phone-gen.js phoneAutoBlocked({kind})。
//                          【只管这三种】。不管：头像描述、群成员变动后的接话（用户自己的动作直接引起的，一直开着、不给选项；接话仍看这个群自己的 autoMsg）、
//                          用户点发送 / ↻ / 重试（含排队）、用户发帖 / 评论后好友的回应（归 react）。关着时各分项的值留着、界面灰掉；不计数、不推进 handledUntil。
//                          appointOn（平时请求里拼不拼约定规则）【不看】calendar 勾选，只跟 off 走——提示逐字节不变、不破缓存；所以只关「日历到点」时角色仍能在聊天里订事项、日历里照样出现，只是到点不自动发。
//                          日历从不允许变成允许（界面上拨总开关或日历勾选那一下）：先把所有会话的 handledUntil 推到现在再存开关——关着期间到点的事项不补发。
//                          自动请求失败（报错 / 超时 / 空回复）：界面上什么都不出现（不写气泡、半截也不写；不通知、不 toast、不留「重试」、不动未读），只记一行 console（phone-gen.js logAutoFail，报错最多前 200 字）。
//   PhoneRecord.autoUsage  {day: 'YYYY-MM-DD'（本地日期）, used: number, sent?: number, who?: string[]}   今天已经问了几次、今天角色「真的发了」几次（sent：主动消息真写入了气泡、刷朋友圈那一轮真发了帖才算，> 0 才写）、问过谁（会话 id，最多 50 个）。
//                          （appts——约定每天的次数——2026-11-30 随约定一起废了，读到就丢。）
//                          【当前状态】：不进备份、恢复时不动；只在真的要发一次主动消息判断之前写；翻日后第一次要发时整个换成新的一天。没用过 = 不写。
//   PhoneSession.autoMsg   false = 这个好友的主动消息开关关了（会话右上角菜单「主动消息」；默认开，不写）。关着时它的约定也不触发、平时请求里不拼约定规则。
//                          跟着会话进备份；判重签名（sessionSig）不看它。
//   PhoneSession.appointments  {id, at: 约定时间（毫秒）, what: 事由（≤ 60 字，一行）, made: 存下的时间（毫秒）, tries?: 已经开始过几次请求（1 / 2）, failed?: true}[]   最多 3 条，按 at 排。
//                          tries / failed（2026-11-29 加的）：没触发过 = 都不写；tries 在发请求之前写，failed 在请求失败之后写（见上面「约定」的失败规则）。
//                          【内容】，跟着会话进备份（tries / failed 也跟着：恢复进来的会话不会把试满了的约定又试一遍）；判重签名不看它（恢复时已有会话的约定不动，新会话带着自己的约定进来；
//                          新会话里恢复那一刻已经到点 / 过期的约定（at <= now）并入时丢掉，2026-11-29 复核后加的：别人给的一份备份一恢复就触发请求）。
//                          读入容错（normalizeAppointments）：不是数组 = 没有；坏项丢掉；tries 不是 ≥ 1 的数 = 没有，大于 2 的夹到 2（= 不再发）；failed 只认 true；
//                          多于 3 条留最近存进来的 3 条（按 made）；空了不写这个键。
//   PhoneMessage.auto      true = 这一条是主动发来的（主动消息或约定触发的；只在 assistant 的气泡上）。用来数「连着主动发了几批没回」；不显示、不发给模型。
//                          重新生成一批主动消息 = 普通的重新生成（新的一批没有 auto、时间是现在）。
//   上一次检查的时间：只在内存里。
//   没用过手机 / 没有好友 / 总开关关着的人：一个请求都不发，存储里一个键都不多写。
//
// ■ 所有可能自动发请求的路径（都在 src/ui/phone/phone-auto.js 的 runAutoCheck 里，经 phone-gen.js phoneReply 的 auto 参数发出去）：
//   启动就绪后一次、回到可见时（≥ 10 分钟一次）。每条路径上挡着的检查见上面「什么时候检查」；测试用的手动入口 runAutoCheck({now}) 走同一条路。

// ───────────────────────────── Calendar（日历）（2026-11-30；纯逻辑 src/phone-calendar.js，存储 src/ui/phone/calendar-store.js，调度 src/ui/phone/phone-auto.js，界面 src/ui/phone/chat/calendar.js、calendar-edit.js） ─────────────────────────────
//
// 用户定的：把「约定」改成看得见的日历，覆盖上面「约定」那一小节的规则。又是会自动花额度的功能：「绝不多发请求」仍是第一要求。
//
// ■ 界面：Chat 底部第四栏（Chats / Moments / Calendar / Me）
//   议程列表：所有好友的事项按天分组（日期小标题「今天 · 11月30日 星期一」），每条：时间、事由、给谁（头像 + 名字；所有好友 = 「所有好友」）、重复的带循环标志和「每天 / 每周 / 每月 / 每 N 小时」、
//   角色订的带「约定」小标记。还没到的在上面（不重复、时间过了但还有相关好友没处理到的 = 「到点了」一组，排最前）；已结束的收在最下面默认折叠的「已结束（N）」里。空状态一句话。
//   顶栏右侧「+」→ 添加页；点一条 → 编辑页（改时间 / 事由 / 给谁 / 重复，删除先确认）。角色订的、用户加的都能改能删。只读 / 写被拒：能看不能改（控件灰、顶上一句原因）。
//   添加 / 编辑页：事由（一行 ≤ 60 字）、日期 + 时间（原生 date / time）、给谁（所有好友 / 勾几个好友）、重复（不重复 / 每 N 小时（1–720）/ 每天 / 每周 / 每月）。时间可以是过去（直接是已结束的记录）。
//   删了卡的好友在「给谁」和议程里显示「还不是好友」。会话菜单里没有入口。
//
// ■ 数据：'phonecal' → {v: 1, events: CalEvent[]}（没用过 = 没有这个键；删光了删键）
//   CalEvent {id, at: 第一次的时间（毫秒）, what: 事由, who: 'all' | 卡 id[]（用卡 id 不用会话 id：恢复时卡有现成的映射；同朋友圈）,
//             rep?: {unit: 'hour', n: 1–720} | {unit: 'day'|'week'|'month'}, by: 'me'（用户加的）| 'char'（角色在聊天里订的）, since: 毫秒}
//   since = 存下 / 改了时间或重复规则 / 恢复进来的那一刻：【早于 since 的各次一律算已结束】——所以加一个过去时间的事项、恢复一份备份都不会花钱。只改事由 / 给谁不动 since。
//   重复按本地时间展开（每天 8 点 = 本地 8 点）；每月遇到没有那一天的月份取月末（暂定）。没有结束日期。
//   【内容】：进整体备份 phone.calendar.events（{at, what, who, rep?, by}，不带 id、since）；恢复并集，判重 = 给谁（换算后，不看顺序）+ 时间 + 事由 + 重复规则；
//     恢复时总数控制在 MAX_EVENTS（500）以内（2026-11-30）：只丢备份里带进来的——先丢已经结束的（不重复、时间已过，最早的先丢），还放不下再丢剩下的（最早的先丢）；
//     本机的一条不丢；摘要里说丢了几个（planCalendarImport 的 over）。
//     进来的换新 id、since = 恢复那一刻；在恢复事务里写、读回校验、失败撤销。上限：写的时候最多 500 条（先丢最早的「不重复且时间已过」的，还超丢 since 最早的）；读入只防坏数据（5000）。
//   PhoneSession.handledUntil（毫秒）：「已处理到」里由我们写的那一部分。【当前状态】：不进备份；恢复时已有会话不动、新建的会话 = 恢复那一刻。默认不写。
//   读入容错（normalizeCalendar / normalizeEvent）：坏项（没 id、时间不是数、事由空、给谁不对）丢掉，id 重复丢后一个，坏的重复规则 = 不重复，since 坏了 = 0。
//   旧数据迁移：会话上的 appointments（[{id, at, what, made, tries?, failed?}]）第一次读日历时（calendar-store.js ensureCalendarLoaded）转成 who = [这张卡]、by 'char' 的事项，
//     since = made（没试过的：到点照常触发一次）或 max(made, at)（试过的：算已结束，新规则不重试）；日历和这些会话同一个事务写（会话去掉 appointments），幂等（判重）。
//     只读标签页只在内存里合并着显示。旧备份恢复时会话上的约定同样转成事项（since = 恢复那一刻）。PhoneRecord.autoUsage.appts 读到就丢。
//
// ■ 「已结束」只有一条规则（phone-calendar.js handledAt / dueOf）
//   「已处理到」(会话) = max(会话最后一条消息的时间（不算 system 灰字）, handledUntil, 建会话的时间)。
//   一个事项（或重复事项的某一次）的时间 ≤ max(这个好友的「已处理到」, 这个事项的 since) = 对这个好友已结束。
//   新加好友 = 建会话的时间起算（「所有好友」的旧事项不对它补触发）。清空聊天记录：事项不动，handledUntil = 现在（不会因为最后一条消息没了而补触发）。
//   删好友：只属于它的事项删掉、几个好友的去掉它（剩下没人就删掉）；「所有好友」的留着。同一个事务。
//
// ■ 触发（phone-auto.js runAutoCheck 的第 1 步；检查时机不变：启动就绪后一次、回到页面 ≥ 10 分钟一次）
//   对每个好友（单聊、卡还在；同一张卡只看第一个会话）：时间落在 (「已处理到」, 现在] 里、而且晚于 since 的各次 = 到点了（重复的把这段里的各次都算上）。
//   有的话给这个好友发【一次】请求（phoneReply auto {kind: 'calendar'}），末尾说明（phone-calendar.js calendarDueNote）列出这些事（重复的写「错过了 N 次，最近一次是 …」），允许 [不发]。
//   【每个好友每次检查最多一次请求】，不管攒了多少事；一次检查里因事项触发的请求最多 = 好友数，再加硬顶 CAL_PER_CHECK（10）。这次因事项发过请求的好友，同一次检查里不再问它主动消息。
//   不算每日主动消息次数、没有每日上限；但受主动消息的总开关和这个好友的「主动消息」开关管（关着时不触发、事项留着，之后随聊天自然变成已结束）。
//   【防重复花钱】发请求之前先把这个会话的 handledUntil 推到「现在」并落盘（phone-store.js setHandledUntil，写成功才发）——
//     请求成功、失败、[不发]、刷新、崩溃，这批都不会再触发第二次。失败不重试（用户同意）。
//   不触发、也不推进 handledUntil：用户正开着这个会话 / 手机或 RP 正在生成 / 写被拒（只读、停止保存、正在恢复）/ 模型没配好（这几条整次检查都停）。
//     用户之后在这个会话里发了消息 → 最后一条消息越过它们 → 已结束、不再触发（那次平时的请求里角色已经看到「到点了」）。
//   气泡时间戳：到点事项里最晚那一次（不晚于现在；写回时再保证不早于会话最后一条 +1ms、不早于已读位置 +1ms）。
//   自动请求（主动消息、事项到点、朋友圈、头像描述）的回复里【不产生新事项】：标记照样去掉不显示、一律不存。
//     2026-11-30 起规则【照拼】（主动消息、事项到点、朋友圈三种的第一条 system 和平时的请求逐字节一致，命中提示缓存；phone-prompt.js fixedRules），但标记一律不存。
//   自动请求（主动消息、事项到点、朋友圈三种）有总超时 3 分钟（phone-gen.js AUTO_TIMEOUT_MS）：流卡住时到点 abort、当失败（不重试；先落盘的规则不变），忙碌标记一定清掉。
//   【连着没回就停】（2026-11-30 用户定的）：这个好友最近连续 AUTO_MAX_UNANSWERED（2）批自动发来的消息用户都没回（主动消息和事项到点触发的合在一起数，
//     phone-auto.js unansweredAutoBatches：从末尾往前到最近一条用户气泡为止，auto: true 的 assistant 气泡按 gen 数；事项触发的气泡本来就带 auto: true；
//     回 [不发] 的那次不产生气泡、不算一批）→ 不再因事项给它发请求（phone-calendar.js calendarHeld；dueSessions 不选它，调度里发之前再按现读的会话查一次），
//     【不推进 handledUntil】。用户在这个会话里回了消息 → 最后一条消息越过那些到点的事 → 按上面的规则算已结束（不补发）。每小时的重复事项、用户一直不回 = 一共只发 2 次。
//     仍然没有每日上限、每个好友每次检查最多一次。
//
// ■ 平时的请求（phone-gen.js phonePromptFor，非自动；不管开关）：最后那条 system 里、「现在是……」之后（phone-calendar.js calendarPromptNote）：
//   「（日历上已经到点、还没提过的事：…。可以在这次回复里自然地提一下。）」——这里的「已处理到」不算末尾那一批还没回过的用户气泡（promptHandledAt），
//     所以正聊着时到点了，角色在这次回复里就会提；
//   「（日历上接下来的事：12月1日 星期二 08:00 叫对方起床（每天）；…。）」——下一次在 (现在, 现在 + 7 天] 里的，最近的最多 5 条。
//   有这两段时一定带「现在是……」；一个事项都没有（或都和这个好友无关、都在 7 天以后）= 不带，请求逐字节不变。
//
// ■ 角色订事项的标记（平时的请求、总开关和好友开关都开着时，系统提示里拼 phone-calendar.js CALENDAR_RULE；位置同原来的约定规则，每次一样的字）
//   [约定:YYYY-MM-DD HH:MM 事由]，重复写在时间后面：[约定:2026-12-01 08:00 每天 叫TA起床]（每天 / 每日 / 每周 / 每星期 / 每礼拜 / 每月 / 每小时 / 每N小时 / 每 N 个小时，后面要跟空白或分隔符）。
//   认不出重复写法（「每两天」、N 不在 1–720）= 当不重复，那几个字留在事由里。时间要在现在 + 10 分钟之后、一年以内；一次回复最多 3 条；同样内容的不重复加。
//   标记行永远不显示成气泡（splitReply 不管开关一律去掉）；认出的和气泡在同一个事务里写进日历（phone-store.js appendReply 的 calendarMarks）。
//
// ■ 所有会因事项发请求的路径：只有 phone-auto.js runAutoCheck 的第 1 步（启动就绪后一次、回到页面 ≥ 10 分钟一次；测试入口 runAutoCheck({now}) 走同一条路）。
//   上界：每次检查 ≤ min(好友数, 10) 次；同一个好友同一批到点的事一生 1 次（handledUntil 先落盘）。界面上加 / 改 / 删事项、迁移、恢复备份都不发请求。

// ───────────────────────────── 图片搜索接口（2026-11-29；纯逻辑 src/phone-imgsearch.js，存储 src/ui/phone/imgsearch-store.js，请求 src/ui/phone/web-image.js，界面 src/ui/phone/chat/me-imgsearch.js） ─────────────────────────────
//
// 用户自己加的、可能带 key 的图片搜索服务，给「角色搜图」用。为什么是「自定义」：各家免费的接口都在收紧（谷歌的已关，Pexels 不发新 key），
// 写死哪家都可能过几个月就失效，所以让用户自己填：请求地址模板、key 放哪、结果里图片地址在哪。
//
// ■ 搜图的顺序（web-image.js realSearch）
//   用户加的、开着的接口按列表顺序试（一次搜图最多试 IMGSEARCH_MAX_PER_SEARCH = 2 个，不管带不带 key；每个 10 秒超时）→ 必应（经 r.jina.ai）→ 维基共享资源 → 都没有 = 「图片加载失败」。
//   某个接口失败只影响这一次（不自动关掉它；控制台记一行「名字 + 原因」，原因是我们写的人话，不含 key）。没加过 / 都关着 = 和以前完全一样。
//
// ■ 一条配置（存储里的 ImgSearchProvider）
//   {id, name, url, host, keyIn, keyPrefix?, headerName?, path, apiKey?, off?: true}
//   url        请求地址模板：必须 https://、不带用户名密码、主机是公网的（不是本机 / 内网 / 没有点的名字）；必须有 {q}（发请求时 encodeURIComponent）；
//              {key} 只在 keyIn = 'url' 时有、而且必须有；别的 {xxx} 当写错；占位符只能在主机名之后（不然关键词 / key 就能决定请求发到哪）。
//   host       保存时按模板算出的主机名（小写）。读入时不信存储里的值，按 url 重算。
//   keyIn      'none' 不用 key / 'url' 地址里的 {key} / 'header' 请求头 Authorization: <keyPrefix><key> / 'customHeader' 请求头 <headerName>: <keyPrefix><key>
//   keyPrefix  可选前缀（如「Bearer 」「Client-ID 」），可打印 ASCII，≤ 30 字
//   headerName 自定义请求头名：字母数字和 -；浏览器不让页面设的（Cookie、Host、Origin、Referer、Content-Length、Proxy-*、Sec-* 等）不收
//   path       结果里图片地址的位置：点分路径。名字 = 取字段；数字 = 数组第几个；* = 数组里第一个取得到合格地址的；当前是数组、下一段却是名字 = 当成 *.名字
//              （hits.webformatURL = hits.*.webformatURL）。最多 12 段、200 字；__proto__ / constructor / prototype 不收
//   apiKey     可打印 ASCII、不含空格、≤ 500 字。没有 = 没填（keyIn 不是 none 时，搜图跳过它的请求：buildRequest 报「还没填 key」）
//   off        true = 关着（搜图时不试）。默认开、不写
//   note       「擅长什么」（2026-11-30，可选）：一行字、≤ 60 字，原样写进给角色的规则（「名字：擅长什么」）；默认空不写字段；跟着这条配置进备份；判重（sameShape）不看它
//   最多 MAX_PROVIDERS（20）条。读入容错（normalizeProviders）：不是数组 / 不是 {version, list} = 没有；每条重新校验，不合格丢掉；id 缺 / 重复补；坏数据不让页面打不开。
//
// ■ 存在哪：IndexedDB 单独的键 'imgsearch' → {version: 1, list}（键名故意不以 phone 开头：整体备份按键名白名单读存储，不会把它原样带走）。
//   【两种版本都存在这个浏览器里】，和本地版的模型 key（在服务端 ~/.smalltalk/config.json）不同：图片搜索的请求是页面直接发的（不经本地服务端），
//   key 总得在页面手里；放到服务端还要加一条「替页面转发、带上 key」的路，多开一个口子不划算。所以照网页版模型 key 的做法。
//   没加过的人：没有这个键，存储形状、备份文件、请求都和以前逐字节一样。删光了 = 删掉这个键。
//   【当前选择 / 内容】：配置本身算内容（用户自己填的），开关 off 算当前选择（恢复时新加的一律先关着）。
//
// ■ 界面（Chat →「Me」→「接口」页下面的「图片搜索」一组）：列表（名字 + 主机名、开关、↑ ↓、编辑、删除（点两下确认）），空的时候一句「没加也能用：会用必应和维基共享资源」；
//   「添加」/「编辑」是同一个表单：从模板填（Pixabay、Unsplash，只预填，旁注「没验证过，填了点测试」）、名字、地址模板、key（密码框，new-password，保存后清空；
//   改有 key 的那条时留空 = 不改，另有「清除已保存的 key」）、key 放哪、前缀、请求头名、图片地址的位置（下面给例子）、「测试」（关键词 cat 真发一次：
//   成功出缩略图——按聊天里的样子 crossorigin=anonymous + no-referrer 显示，显示不出来另说一句；失败说原因：HTTP 状态、跨域被拦 / 网络不通、要求跳转、超时、不是 JSON、按位置取不到）。
//   改了地址的网站（主机名）又没填新 key → 原来的 key 清掉（同接口页的站点绑定），保存后提示一句。只读 / 停止保存 / 正在恢复时控件都灰掉。
//   网页版里不出现任何命令行类接口的字样。
//
// ■ key 的规矩（照 CLAUDE.md「key 的规矩」）——key 可能出现的每个出口和挡着它的检查：
//   - 请求：phone-imgsearch.js buildRequest 拼地址 / 请求头，拼完核对 https、无用户名密码、主机名 === 保存时的 host；fetch 用 redirect: 'manual'（不跟重定向，
//     opaqueredirect / 3xx 当失败）、credentials: 'omit'、referrerPolicy: 'no-referrer'、cache: 'no-store'、mode: 'cors'。只由页面发，不经本地服务端；离线缓存脚本对跨源请求原样放行（没改）。
//     发给必应 / r.jina.ai / 维基 / 模型接口的请求里没有它（那几条路根本拿不到配置）。
//   - 界面：imgsearch-store.js 给界面的都是 publicProvider（只有 hasKey）；表单里的密码框只在输入时有值，保存后清空；已保存的 key 不回显。
//   - 报错 / 提示条 / 控制台：原因都是 phone-imgsearch.js failText 写的人话，只带主机名，不带上游的原文、不带带 key 的完整地址；redactKey 留给以后要带上游原文时用。
//   - 聊天记录 / 发给模型 / 「拼装」：气泡里只记关键词和图片地址（webimg），发给模型的是「[图片:关键词]」原文；取到的图片地址里要是含着 key（原样 / 编码 / JSON 转义），
//     pickImageUrl 当没取到（不然它会进聊天记录和明文备份）。
//   - 整体备份：备份顶层 imgSearch: [{name, url, keyIn, keyPrefix?, headerName?, path, apiKey?}]（没有 id、host、off）。只经 exportImgSearchForBackup 出去；
//     跟着「接口和 key」那一套：apiKey 算进 secrets → hasKeys → 必须设密码、整个文件加密、文件名带警示词；不加密的文件里去掉 apiKey；exportSelfCheck 的
//     「明文里任何一层都不许有名为 apiKey 的字段」「非密文部分搜 key」原样管到它。本地版一样（key 在浏览器里，就照网页版的规矩带上、强制加密）。
//     恢复：parseBackup 里明文文件的 apiKey 丢掉（说一句），只有从加密容器解出来的才保留；planImgSearchImport：同样的一条（地址模板、key 放法、前缀、请求头、位置都相同）
//     只在本机没 key 时补 key，新的加在最后、【先关着】（恢复后要用户自己去打开：一份手改的备份能加一条指向别处的接口，先关着就不会悄悄把关键词发过去），名字撞了加「（来自备份）」。
//     「空浏览器」判定里有图片搜索接口 = 不是空的（isEmptyForRestore 的 imgSearch）。
//   - 从别处进来的数据：酒馆 zip（importBackupObject 不处理它）、卡、预设、聊天记录的导入都碰不到这组配置——只能在表单里手动加，或从自己的整体备份恢复。
//   - 沙箱：前端卡 / 脚本的宿主方法（frame-host.js、script-host.js）没有任何一个读手机的数据或这组配置。
//   - 页面被注入脚本（XSS）时照样能读 IndexedDB——和网页版模型 key 同样的实话。
//
// ■ 返回的图片地址（webimg.src = 'custom'）
//   只收 https、不带用户名密码、不是本机 / 内网地址、≤ 2048 字（phone-web.js isPublicHttpsUrl）、不含 key。气泡上记 webimg.src = 'custom'，
//   读入时（cleanWebImg）只有带这个标记的才按「https 的公网地址」放宽，必应 / 维基来源的仍按各自的域名白名单。
//   恢复备份 / 导入进来的会话里的 custom 地址【照常显示】：它只是让浏览器去加载一张图（<img crossorigin=anonymous referrerpolicy=no-referrer>，不带 cookie、不带 referrer、不带任何凭据），
//   和用户打开一个带外链图片的网页同一个程度；挡住的是内网 / 本机（不能被拿来探内网）。代价：手改的备份能让页面去加载某个公网地址（对方会知道这个 IP 打开过）——练手项目可以接受。
//   显示时【不加】crossorigin（2026-11-29 复核后改的：很多图床不回 access-control-allow-origin，加了就永远是「图片加载失败」），照样 referrerpolicy=no-referrer；
//   必应 / 维基来源的仍是 crossorigin=anonymous。「测试」按钮的判定：图真的加载出来才算成功。「搜图换头像」要把图下载成字节（types.js「头像」），仍然要跨域头：不回的 = 下载不了 = 什么都不做。

// ───────────────────────────── 头像（2026-11-29；纯逻辑 src/phone-avatar.js，请求 / 执行 src/ui/phone/phone-gen.js，图 src/ui/phone/avatar-image.js，显示 chat-ui.js themAvatarUrl） ─────────────────────────────
//
// ■ A. 头像的描述（界面上不出现任何文字，每轮当人设带着）
//   用户在 Me 页换了自己的头像（setPhoneAvatar 成功）→ me.js 调 phone-gen.js describeMyAvatar(新头像 id)：让手机用的模型看这张图、写一句简短的中文描述（phone-avatar.js avatarDescMessages / descFromReply），
//   存到 PhoneProfile.avatarDesc。界面任何地方都不显示；失败 / 不能看图 / 没配模型 = 没有描述，不重试、不提示。清除头像 = 描述一起没了。
//   花钱的规矩：一次换头像最多一次请求——发之前先把 PhoneProfile.avatarAsked = 头像 id 写进存储（phone-store.js markAvatarAsked，写成功才发；已经是这个 id = 不发）；
//   只有换头像那一下会调到它（启动 / 刷新不补问），所以刷新 / 崩溃不重发。手机或 RP 正在生成：每秒看一次、最多等 2 分钟（AVATAR_DESC_WAIT_MS），等不到放弃这一次。
//   不发：只读 / 停止保存 / 正在恢复、模型没配好（同 phone-auto.js 的判断）、phone-photo.js canSeeImages 为假（命令行类接口）、图读不出来。走 llm.js generate（同一个手机模型），usageLog: false。
//   发给角色的提示：「关于我」那段（phone-data.js phonePersona，个性签名之后）加一行「头像：<描述>」（有才加）；
//   「关于角色」那段：会话有聊天头像且有描述时，卡的 {{description}} 后面接一行「你现在的聊天头像：<描述>」（phone-prompt.js withCharAvatar）。位置固定，头像不变时前缀不变。
//   用卡的原头像、没有描述时不自动花请求去生成描述（角色那段就不带这一行）。
//
// ■ B. 角色在 Chat 里的聊天头像（没有按钮，只能聊出来）
//   PhoneSession.chatAvatar {img: 'phoneimg:<id>' 的 id, desc?: 描述（≤ 60 字，一行）}：覆盖角色卡的头像，只影响手机 Chat（会话列表、聊天画面、顶部通知；目录条目里另记 avatar = img），
//   不动角色卡、RP 不变。图是【另存的一份】（新 id，过 imagePlan 'avatar' 缩到头像尺寸）：不和任何图片气泡共用 id——删了那个气泡头像还在，换掉头像气泡的图也不受影响。
//   「谁引用谁删」：phone-photo.js photoIdsOf 把 chatAvatar.img 也算进这个会话引用的图，换头像 / 换回 / 删好友时旧图在同一个事务里删掉。清空聊天记录不动头像。
//   标记行（角色在回复里单独写一行；和约定标记一样：永远不显示成气泡、写到一半也不显示、格式不对整行丢掉；半角全角括号冒号、【】都认；一次回复只认第一个格式对的）：
//     [换头像:描述]       用这个会话里用户最近发的一张图片气泡的图（从末尾往前最近 30 个气泡内；找不到就什么都不做）。描述由角色顺手写，可以空：[换头像]
//     [搜图换头像:关键词]  走角色搜图那条路（自定义接口 → 必应 → 维基）搜一张，下载下来存（credentials omit、no-referrer、cors、15 秒、≤ 8 MB）；搜不到 / 下载不了就什么都不做。描述 = 关键词。
//                         「让对方可以发网上的图片」（PhoneRecord.rules.webImage）关着时无效。用户自己加的接口给的图床多半不回跨域头，下载不了 = 什么都不做
//     [换回头像]          删掉聊天头像，回到角色卡的头像（本来就没有 = 什么都不做）
//   执行时机：平时的请求（不是 auto）、回复里写下了至少一个气泡时，和气泡【同一次写】（appendReply 的 avatar）。回复只有标记没有字 = 当空回复，什么都不做。
//   规则文字（phone-avatar.js avatarRule，平时的请求在系统提示里约定规则之后拼；固定的字，只随 webImage 开关有两种）：
//     「你可以换自己在聊天软件里的头像，但只有对方明确提出让你换头像、或者你们商量好了要换时才用，每次回复最多一个，单独占一行：用对方刚发给你的那张图片当头像，写 [换头像:一句对这张图的简短描述]；
//       自己去网上找一张，写 [搜图换头像:关键词]（关键词规则和发网上的图片一样）；换回原来的头像，写 [换回头像]。这一行对方看不到，页面会替你换好。」（webImage 关着时没有搜图那一句）
//   【单独占一行】（2026-11-30）：去首尾空白后整行就是一个标记才算（phone-avatar.js stripAvatarTokens）；夹在句子里的当普通文字原样显示、不执行。
//   主动消息 / 日历到点 / 朋友圈的自动请求：2026-11-30 起【照拼这条规则】（前缀和平时的请求逐字节一致，命中提示缓存），但【不执行这类标记】（标记照样去掉不显示）。
//
// ■ C. 换头像的提醒（只进请求，界面上没有）
//   setPhoneAvatar 记 PhoneProfile.avatarAt = 换头像的时间。每个会话的下一次请求（平时的和自动的都算）在最后那条 system 里（时间那句之后、自动请求的说明之前）带一句
//   「（对方刚换了头像：<描述>。）」（还没有描述就只说换了头像；phone-avatar.js avatarChangedNote），条件 avatarNoteDue：现在有头像、会话的 avatarSeen 比 avatarAt 早、会话建于这次换头像之前。
//   这次回复写下了气泡 → 同一次写里记 PhoneSession.avatarSeen = avatarAt，之后就不再带（请求失败 / 空回复 = 下一次再带）。角色自己换的头像不用提醒它。清除头像不提醒。
//
// ■ 数据（默认值都不写；没用过的人存储形状不变；读入容错见各函数）
//   PhoneProfile.avatarDesc   头像的描述（【设置】，跟着个人资料进备份：phone.profile.avatarDesc，头像的图丢了就不带；判重 / profileChanged 不看它）。只在有 avatar 时认
//   PhoneProfile.avatarAt     换头像的时间（毫秒）    【当前状态】：不进备份（profileForBackup 去掉）；恢复时随个人资料整份换掉（= 没有，不提醒）
//   PhoneProfile.avatarAsked  这张头像已经问过模型了（= 头像 id）  【当前状态】：同上
//   PhoneSession.chatAvatar   见 B（【内容】，跟着会话进备份；图进 phone.photos（和聊天图片同一个勾），恢复时换新 id，备份里没带图 = 去掉聊天头像；
//                             判重签名不看它，已经存在的会话恢复时不动它的头像）
//   PhoneSession.avatarSeen   见 C（跟着会话走，判重签名不看）
//   PhoneIndexEntry.avatar    = chatAvatar.img（能重建）
// ■ 本任务新增的自动请求只有 describeMyAvatar 一条（换头像那一下、最多一次）；B 的搜图 / 下载只在角色写了标记的那次平时请求的回复之后发生，不是模型请求。

// ───────────────────────────── 朋友圈（Moments）（2026-11-29；纯逻辑 src/phone-moments.js，存储 src/ui/phone/moments-store.js，请求 src/ui/phone/moments-gen.js，调度并进 src/ui/phone/phone-auto.js） ─────────────────────────────
//
// （这一步当时只有数据层、提示拼装、生成和调度；界面后来做了：chat/moments.js。以下契约仍有效，后面加的 to / mention / @ 见文件末尾补记 J。）
// 又是一个会自动花模型额度的功能，所以第一条规矩和主动消息一样：「绝不多发」，比功能完整更重要。
//
// ■ 谁参与、谁看得见什么
//   - 只有好友（有单聊会话、卡还在的卡）参与；用户自己也能发。帖子、评论、点赞的作者 by = 'me' 或【卡 id】（不用会话 id：恢复备份时会话换新 id，卡有现成的映射）。
//   - 角色发的帖子、角色的评论：用户和所有好友都看得见（好友之间互相看得见）。
//   - 用户的帖子：发的时候选「对谁可见」——所有好友（vis 不写；含以后加的好友）/ 勾的几个（vis = 卡 id 列表）。用户帖子下面的评论和点赞，只有看得见这条帖子的角色能看到。
//   - 【看不见某条帖子的角色，之后任何请求里都不带这条】（连同它下面的评论、点赞）：phone-moments.js canSee 是唯一的判断，事件、朋友圈请求的列表、回应的对象都过它。
//
// ■ 存储：'phonemoments' → MomentsRecord（IndexedDB smalltalk / kv；和别的手机键并列；第一次真写东西才建；记录空了删键）
//   {v: 1, posts?: MomentPost[], readAt?: number, rounds?: {day, used, who?: 卡 id[]}, lastRound?: {[卡 id]: 毫秒}, roundAt?: number,
//    pending?: {kind: 'react'|'reply'|'mention', cardId, postId, commentId?}[]}
//   MomentPost {id, by: 'me'|卡 id, text, at,
//     images?: 'phoneimg:<id>' 的 id[]（只有用户的帖子；最多 9 张，处理规则同发图片 imagePlan kind 'photo'）,
//     webimg?: {q, thumb?, full?, page?, title?, src?}（只有角色的帖子；同 PhoneMessage.webimg：现搜不存、只有关键词和地址，读入时 phone-web.js cleanWebImg 清洗）,
//     vis?: 卡 id[]（只有用户的帖子；没有 = 所有好友；[] = 谁都看不见）,
//     likes?: {by, at}[]（同一个人只有一个）, comments?: {id, by, text, at, re?: 回复的那条评论的 id, to?: 'me'|卡 id（被回复者，2026-12-05，补记 J）}[]（按时间排）}
//   【内容】：posts。【当前状态】（只在本机、不进备份、恢复时不动）：readAt（朋友圈已读到哪）、rounds（今天轮了几次「刷朋友圈」、轮到过谁）、
//     lastRound（每张卡上一次轮到的时间，轮换用）、roundAt（上一轮的时间，两轮之间的间隔用）、pending（还没发的回应请求）。
//   上限（phone-moments.js 的常量）：帖子最多 MAX_POSTS（200；用户可在设置里改，auto.keep）条、每条最多 MAX_COMMENTS（50）条评论——【写的时候】裁（capMoments，丢最老的），
//     被裁掉 / 删掉的帖子里的图在同一个事务里删掉（droppedMomentImages，「谁引用谁删」）。读入时不按它裁（恢复取并集时不能顺手删本机的东西），
//     只有防坏数据的兜底（2000 条 / 500 条）。正文最长 1000 字、评论 300 字（按码点）。
//   读入容错（normalizeMoments / normalizePost）：不是对象 = 没有；坏帖子（没有 id、作者、时间，或者没字没图没搜图）丢掉；id 重复丢后一个；图只认用户的、搜图只认角色的；
//     坏评论 / 坏点赞丢掉；坏的状态字段当没有。不认识的字段原样保留（只挡 __proto__ 之类）。
//   没用过朋友圈 / 没有好友的人：没有这个键（有好友后，每天的自动轮次第一次真发请求时会建这个键：要先把轮次落盘）。
//
// ■ 设置（PhoneRecord.auto 上，和主动消息的设置同一处；【当前选择】：存本机、不进备份；默认值不写）
//   moments?: 0     自动「刷朋友圈」的开关（2026-12-03 起）：只认 0 = 关；别的（含以前存的 1–10）一律当开，默认开、不写。开着 = 每个好友每天最多一轮，没有每天总轮数；两轮之间至少 30 分钟
//   react?: false    用户发帖 / 评论之后让好友回应，默认开（不写）；关着时用户在朋友圈的操作【一个请求都不发】
//   keep?: 20–2000   朋友圈最多保留多少条帖子，默认 200（不写；phone-auto.js MOMENTS_KEEP_*）。只在【写朋友圈时】裁（capMoments(rec, keep)），改小设置那一刻不删帖子
//                    恢复备份后帖子总数超过它时，恢复在同一次写里把它调高到刚好容得下（≤ 2000，phone-backup.js planPhoneImport；摘要里说一句）——
//                    这是恢复【唯一】会改的当前选择：不调高的话，下一次任何朋友圈写入就会按它裁掉最旧的帖子（可能是本机原有的）。只调高、不调低。
//   【主动消息的总开关（auto.off）、好友的主动消息开关（PhoneSession.autoMsg）都不管朋友圈】（用户定的）。——2026-12-08 改了：auto.off（「自动消息」的总开关）+ moments（「刷朋友圈」勾选）管每天的自动轮次（round），不管 react / reply / mention；好友开关仍不管。
//   读写：moments-store.js momentsSettingsNow() / setMomentsSettings({daily, react, keep})（内部是 phone-store.js setAutoSettings 的 moments / react）。
//
// ■ 并进每个角色平时的聊天请求（phone-gen.js phonePromptFor → args.momentEvents → phone-prompt.js buildPhonePrompt）
//   - 这个角色看得见的每一件事一条事件（phone-moments.js momentEvents）：帖子、评论、回复、点赞各一行，开头是「[朋友圈] 」，比如
//       [朋友圈] 阿明发了一条朋友圈：今天去爬山了（配了 2 张图）
//       [朋友圈] 我评论了阿明的朋友圈「今天去爬山了」：好厉害
//       [朋友圈] 阿明在阿明的朋友圈「今天去爬山了」下回复我：哈哈
//       [朋友圈] 阿强赞了我的朋友圈「新买的相机」
//     名字：这个角色自己 =「我」；用户 = 发给模型的「我」的名字（profile.name，没有就是「对方」）；别的角色 = 卡名（没有 =「一位好友」）。「……」里是帖子正文的前 12 字（没有字 =「[图片]」）。
//   - 和聊天气泡合在一起按时间排（phone-moments.js mergeTimeline：气泡顺序不动，事件插在第一条比它晚的气泡前面，同一时刻气泡在前），
//     相邻的几件事合成一条 role 'system' 的消息（用 '\n' 连），一起受 preset.history（「保留气泡数」）管：最后 N 条里事件和气泡一起数。
//   - 【提示缓存】：事件的文字只由这件事本身的数据决定——新评论 / 新点赞是新的一行，旧的那一行逐字不变，历史的前缀稳定。（删帖会让它那几行一起消失，这是唯一会改历史的情况。）
//   - 别的角色的人设、和用户的聊天一概不进来，只有名字和公开的帖子 / 评论。图不发给模型（只有「配了 N 张图」「配图：关键词」）。
//   - 事件【不进宏的 chat、不参与世界书扫描】（那是别人写的公开动态，不该触发这张卡的世界书条目）。
//   - 一条事件都没有时 phonePromptFor 不放 momentEvents，请求和以前【逐字节一致】。
//   - 聊天回复里模型照抄的「[朋友圈] ……」行不变成气泡（phone-reply.js splitReply，isMomentEchoLine）。
//
// ■ 三种朋友圈请求（moments-gen.js momentsRequest；全部走平时手机聊天的同一条路：phonePromptFor（按「自动请求」拼：不拼约定 / 换头像规则、不带图、不抓网页）
//   + buildPhonePrompt + llm.js generate（同一个手机模型、同一套 key 规矩，usageLog: false）；同一个忙碌标记 phoneGen.busy——同一时间整个手机只有一个请求）
//   提示 = 这个角色平时的提示（自己的人设、和用户的聊天、它看得见的朋友圈事件）+ 最后那条 system 末尾的一段说明（args.autoNote，phone-moments.js momentsView）：
//   说明里列出这次可以操作的帖子和评论，用【临时编号】指代（只在这一次请求里有效；帖子 1、2、3……新的在前；评论「帖子编号-这条帖子下的第几条」）。
//   1. 'round'（每天的自动「刷朋友圈」）：列它看得见的最近 15 条帖子（每条最近 20 条评论、点赞的人）；可以自己发一条、评论 / 回复 / 点赞、或什么都不做。
//   2. 'react'（用户发了帖子）：只列这一条；可以点赞、评论（1 条），或不理。
//   3. 'reply'（用户评论了角色的帖子 / 回复了角色的评论）：只列那条帖子；可以回复（1 条）、点赞，或不回。
//   标记（每样单独一行；半角 / 全角括号冒号、【】都认；编号前可以带 # 或【】）：
//     [发朋友圈:内容]        发一条（只有 round；最多 ROUND_MAX_POSTS = 1 条）
//     [配图:关键词]          给这次的新帖配一张网上的图（只有 round、而且这次有新帖；关键词规则同角色搜图；聊天预设的「让对方可以发网上的图片」关着时不搜）
//     [评论:编号:内容]        评论一条帖子
//     [回复:编号-第几条:内容]  回复一条评论
//     [点赞:编号]            点赞
//     [不发]                什么都不做
//   上限：round 评论 + 回复 + 点赞合计最多 ROUND_MAX_REACTS（3）个；react / reply 评论 + 回复最多 1 条、点赞最多 1 个。
//   【同一条帖子下，同一个角色最多说 REPLIES_PER_POST（2）句】（评论 + 回复合计，之前说过的也算；点赞不算）：超出的丢掉（写入时在事务里按现读的记录再查，applyMomentActions）。
//     2026-12-31：回复【用户】评论的那几条不占这个上限、也不受它拦（见文件末尾「补记：朋友圈回复用户不占上限」，下面各处的「说满 2 句」以那节为准）。
//   回复【只认标记，其余文字全部丢掉】（它不是聊天：一个字都不变成气泡，也不存）；格式不对的行整行丢；编号在这次的编号表里找不到的丢；看不见 / 已经点过赞的丢；
//     思维链 / 状态栏（<think>、<details>）里的不算。朋友圈请求的回复不产生约定、不换头像（不看那两种标记）、不抓网页；可以搜图（[配图:…]）。
//   给角色的说明原文（round；react / reply 是同样的口吻，只给那几个动作）：
//     （这不是对方发来的消息。）现在是 <时间>，你在刷朋友圈。你能看到的最近的朋友圈（编号只在这一次有效，新的在前）：
//     【1】<谁>（<M月D日 HH:MM>）：<正文>（配了 N 张图）
//       【1-1】<谁>：<评论>
//       【1-2】<谁>回复<谁>：<评论>
//       赞：<谁>、<谁>
//     你可以按你的性格和你们的关系做这些事（每样单独一行，都可以不做）：
//     自己发一条朋友圈：[发朋友圈:内容]（最多 1 条）；想配一张网上的图，再单独写一行 [配图:关键词]（关键词规则和发图片一样）
//     评论一条：[评论:编号:内容]，比如 [评论:1:真好看]；回复一条评论：[回复:编号:内容]，比如 [回复:1-2:哈哈]；点赞：[点赞:编号]
//     评论、回复和点赞加起来最多 3 个；同一条朋友圈下你最多说 2 句话（之前说过的也算）。什么都不想做就只回一行 [不发]。
//     这次不是聊天：不要写聊天消息，只写上面说的标记行，每行一个，别的什么都不要写。
//
// ■ 时间戳（模拟的，phone-moments.js actionAt）
//   round：同主动消息——[现在 − 2 小时, 现在 − 1 分钟] 里的随机一刻，但不早于它回应的那条内容（+1 毫秒）；新帖还不早于时间线上最后一条帖子（保持从旧到新）。
//   react / reply：[max(被回应的那条之后, 现在 − 3 分钟), 现在] 里的随机一刻（几个好友的回应时间错开，不是同一秒）。
//   评论一律不早于这条帖子下已有的最后一条评论（+1，评论永远接在后面）；角色的东西一律不早于 readAt + 1（一定算未读）。
//
// ■ 未读（phone-moments.js momentsUnread；moments-store.js momentsUnreadCount / markMomentsRead）
//   算未读：角色发的新帖、角色给用户的帖子点的赞 / 写的评论、角色回复用户的评论（at > readAt）。角色之间互相评论 / 点赞不算（不是冲着用户来的）。
//   也算进 phone-store.js unreadTotal()（Chat 图标 / 顶栏手机图标的角标）。标已读：readAt = 现在和最新一件事里晚的那个。
//   回应的显示（2026-12-03 改：到一个显示一个）：用户发帖 / 评论后别的好友的赞和评论【随到随显示】（原来 2026-11-30 定的「压着、全部结束后一次出现」作废）；数据照常随到随存，发给模型的不受影响。
//     时间线顶上原来那条「好友正在看你的朋友圈（还剩 N 个）· 停止」小条去掉了（stopReactions 留着）。角色卡删掉的好友显示「还不是好友」。
//
// ■ 所有会发请求的路径、各自的上界和挡着多发的检查
//   A. 自动轮次（唯一不是用户亲手触发的）：phone-auto.js runAutoCheck 的第 3 步（在约定、主动消息之后），检查时机和主动消息完全一样（启动就绪后一次、回到页面 ≥ 10 分钟一次），不另起检查。
//      每次检查最多一轮；轮到谁在本地决定（phone-moments.js roundCandidates，不花钱）：朋友圈自动轮次开着（auto.moments 不是 0）、距上一轮 ≥ MOMENTS_ROUND_GAP_MS（30 分钟，每次检查最多一轮、几个好友的轮次散开）、
//      单聊且卡还在、加好友满 MOMENTS_FRIEND_MIN_AGE_MS（2 小时）、今天还没轮到过它；最久没轮到的优先（从没轮到过的最先），一样按卡 id。
//      发之前：baseGate（只读 / 停止保存 / 正在恢复、手机或 RP 正在生成 / 切换存档、手机用的模型没配好；2026-12-08 起也看自动消息的总开关）、用户发帖的回应还在排队时这次不轮；
//      然后【先把轮次落盘】（moments-store.js bumpRoundCount：rounds +1、记下轮到了谁和时间，写成功才发）。请求失败 / 回复是空的也算这一轮（不重试）。
//      它的回复（新帖、评论）【不触发任何别的请求】（不链式：别的角色只在自己的轮次里才会看到它）。
//      【最坏情况下一天自动发的朋友圈请求 = 好友数】（2026-12-03 起每个好友每天最多一轮、没有总轮数上限，花费随好友数涨——用户知道；「两轮之间至少 30 分钟」只会让它更少）。刷新 / 崩溃不会多发（计数先落盘）。
//   B. 用户发帖后的回应（用户亲手触发，不算每日轮次）：publishPost 在写帖子的【同一个事务】里把「看得见它的好友」写进待发清单 pending（最多 REACT_MAX_TARGETS = 30 个；
//      反应开关关着 = 一个都不写）；界面在发布前用 reactionCountFor(visibleTo) 显示「会发 N 次请求」。之后 moments-gen.js drainReactions 串行发：
//      每发一个之前先把它从清单里划掉（落盘成功才发）；手机或 RP 正在生成 / 接口列表还在读 → 排队不设时限、忙就等（2026-12-03 起）；划掉之后才发现手机被占就放回队首（moments-store.js requeuePending）；
//      只读 / 停止保存 / 正在恢复 / 模型没配好 / 反应开关关了 → 不发、丢掉剩下的；一个失败不影响下一个；失败不重试、不打扰（控制台一行）。
//      用户可以中途停掉（stopReactions：清空清单，正在发的那一个是朋友圈的才停）。
//      【页面刷新 / 崩溃后，清单里剩下的不续发】：第一次把记录读进来时丢掉（控制台记一行）——续发更贴心，但请求挂着时刷新的那一个可能已经花了钱，再发就是重复花钱。
//      所以 react 那种请求一条帖子最多 30 次、每个好友最多 1 次；2026-12-05 起评论里 @ 到的人另算（mention），一条帖子最坏 3V，见补记 J。
//   C. 用户评论后的回应（用户亲手触发，不算每日轮次）：addMyComment 在写评论的同一个事务里最多排【1】个请求：
//      回复的是某个角色的评论 → 那个角色；评论的是角色的帖子 → 发帖的角色；其余（在自己的帖子下自言自语）→ 不发。
//      那个角色还得是现在的好友、看得见这条帖子、在这条帖子下还没说满 2 句（满了就不发请求）；反应开关关着不发。发的路径同 B。
//      用户给角色的帖子点赞【不发请求】。
//   D. 恢复备份、读入、删好友、删帖、清空：【不发任何请求】。
//
// ■ 删好友 / 删卡 / 清空
//   删好友（phone-store.js deleteSession 删的是这张卡最后一个单聊会话）：它发的帖子（连同下面所有评论）、它在别人帖子下的评论和点赞、轮次记录里的它、给它的待发请求，
//     和删会话在【同一个事务】里去掉（phone-moments.js removeAuthor；角色的帖子没有本机存的图，不涉及删图）。用户帖子 vis 里的这个卡 id 留着不要紧。
//   删卡（会话留着、只能看）：朋友圈不动；它不再参与轮次和回应（不是「卡还在的好友」）。
//   「清空所有数据」删库里的全部键，'phonemoments' 一起没了。
//   孤儿图：phone-data.js orphanImageIds 多了第 4 个参数（朋友圈记录），帖子里的图不算孤儿。
//
// ■ 备份和恢复（phone-backup.js phoneForBackup / planPhoneImport；ui/backup.js 的恢复事务）
//   PhoneBackup 加一个可选字段 moments: {posts: MomentPost[]}（只有帖子；状态一样都不带）。用户帖子的图进 phone.photos（和聊天图片同一个勾「带上表情包和聊天图片」，
//     取消时 photosOmitted）。没有帖子 = 没有这个字段（没用过朋友圈的人备份和以前逐字相同）。countPhone 多一个 moments（帖子数）。
//   恢复 = 并集（phone-moments.js planMomentsImport）：帖子判重 = 作者（换算后）+ 正文 + 时间；重复的把备份里多出来的评论（作者 + 文字 + 时间判重；回复关系跟着换）和点赞（按作者）
//     并进本机那条，别的一律不动；新的换新 id，作者 / vis 里的卡 id 用 planBackupImport 的 maps.cards 换算（映射不到的原样留着），评论换新 id，
//     图每张各给一个新图片 id（备份里有 → 写进去；没有 → 指向不存在的 id = 显示「图片不在这台设备上」）。进来的东西都算已读（readAt 推到它们之后）。
//     不按 MAX_POSTS 裁；总数超过保留条数（auto.keep）时把它调高（见上面「设置」）。硬上限 2000（2026-11-30）：放不下时丢的是备份里带进来的、最旧的那些，
//     本机的一条不丢，丢掉的帖子的图不写进存储；摘要里说「有 N 条更早的朋友圈没有带进来」。
//     轮次、待发清单、已读位置不从备份拿，所以【恢复不触发任何请求】。同一份导两遍：第二遍零写入。
//   写入：'phonemoments' 和手机其它要改的记录在同一个事务里现读、和第 1 步的快照核对（变了就中止），读回校验，失败撤销时换回写之前的值。
//   「空浏览器」判定：有 'phonemoments' 键 = 有手机数据（hasPhoneData）。
//
// ■ 给界面用的入口（src/ui/phone/moments-store.js；写入口被拒时抛 Error，message 是给人看的原因；只读标签页能看不能写）
//   ensureMomentsLoaded() / listMoments() / momentImage(id) / momentsFriends() / reactionCountFor(visibleTo) / publishPost({text, photos, visibleTo}) / deleteMyPost(id) /
//   toggleMyLike(id) / addMyComment(postId, text, {replyTo}) / deleteMyComment(postId, commentId) / momentsUnreadCount() / markMomentsRead() / onMomentsChange(fn) /
//   momentsSettingsNow() / setMomentsSettings({daily, react}) / pendingReactionCount() / stopReactions()。
//   测试 / 调试：moments-gen.js momentsIdle()、lastMomentsResults()；自动轮次的时钟同主动消息（phone-auto.js runAutoCheck({now, rand})），用户触发的回应用 autoClock。
// ═══════════════════════════ 读书（手机 Reading 应用，2026-11-29） ═══════════════════════════
// 用户定的范围：导入 txt、滚动着读、记住读到哪、划线、选一段丢给角色聊。epub 不做。整体备份：2026-11-30 起带书时备份是 zip（见「整体备份的 zip 形态」）。
// 纯逻辑 src/reading.js；读写 src/ui/phone/reading/reading-store.js；界面 reading-app.js（外壳）/ reading-shelf.js（书架）/ reading-reader.js（阅读）/ reading-send.js（发给好友）。
// 这个应用不发任何模型请求。
//
// ── 存储（三种键，各自多大）──
//   'bookindex'      BookIndex   {v:1, books: BookEntry[]}                          很小（每本书几十字节）。滚动读书时只重写它（旧版本存过的 font 字号档读入时忽略，下次写时去掉）
//   'book:<id>'      BookRecord  {v:1, id, segs: string[], toc: BookTocItem[]}    正文，导入时写一次；最大 20 MB
//   'bookmeta:<id>'  BookMeta    {v:1, id, highlights: BookHighlight[]}            这本书的划线；没有划线时没有这条键
//   'bookcmt:<id>'   BookComments 角色写的段评和总书评（2026-12-29），见末尾「补记：读书评论」
// 没用过 Reading 的人存储里一个键都不多。删书 = 三处一个事务删光。写入全走 state.js patchPhone（和手机共用写入链、同样的只读 / 停止保存 / 恢复中拒绝条件）。
//
// ── 书的切法 ──
// 导入：解码（有 BOM 按 BOM；否则严格 UTF-8，失败再 GB18030）→ normalizeText → buildBook。切成一串「段」segs（每段约 3000 字，章节标题单独成行的书一章一段、长章再切）。
// 划线和进度都以「第几段 + 段内第几个字」为坐标，段导入后不再变，所以坐标永远有效。目录 toc 指向每章第一段的下标；认不出章节时每段一项「第 N 段」。
// 阅读时只把眼前附近的几段放进 DOM（窗口化，见 reading-reader.js 文件头），段里换行原样保留、用 white-space: pre-wrap 画。
//
// @typedef {{id: string, title: string, chars: number, segs: number, added: number, readAt: number, pct: number, hl: number, pos?: {seg: number, off: number}}} BookEntry
//   chars 全书字数；segs 段数；added 导入时间（毫秒）；readAt 上次读的时间（毫秒，0 = 没读过）；pct 读到百分之几（0–100，一位小数）；
//   hl 划线条数（摘抄页据此决定要不要读这本书的 bookmeta）；pos = 读到哪：屏幕顶边落在第 seg 段、占那一段高度的比例换成的字数 off（不用像素：字号一变像素就全错）
// @typedef {{t: string, s: number}} BookTocItem   标题、这一章第一段的下标
//
// ── 划线 ──
// BookHighlight = 聊天划线（Highlight，见「划线」一节）的同一个形状：from / to = {floor: 段号, swipe: 0, offset: 段内第几个字}，note?、at、id；多一个 q = 划的那段原文（跨段时各段用换行连）。
// 位置运算全是 highlight.js 的（textsDoc：楼 = 段，候选 0）。q 的两个用处：摘抄页不读正文就能显示；打开书时拿 q 和按位置切出来的文字比对（reading.js anchorOk），
// 对不上的划线不画、但不删（它还在 bookmeta 里、摘抄页照样列）。一条划线最多 5000 字；一次「发给…」最多带 2000 字。
//
// ── 摘抄页（在 Reading 里，不在 Clippings 里；2026-11-29 用户定的）──
// Clippings 只管聊天划线。书的划线在 Reading：书架顶上「导入」「选择」那一行最右边的「摘抄」→ reading-excerpts.js，
// 所有书的划线按书分组（书名作小标题，可折叠）；每条显示划的原文（q）、备注、「约 N%」；单击跳回书里那个位置并闪一下（openBook 带 seg / off / flash）；
// 「备注」按钮改备注；「选择」里批量删（确认一次，reading-store.js editBookHighlights 一个事务）。没有划线 = 「还没有划线」。顶栏只有 Reading 自己那一栏（返回 + 「摘抄」）。
//
// ── 发给角色聊 ──
// 选中一段 →「发给…」→ 手机 Chat 里的好友列表 → 选一个 → 跳到那个会话，把「《书名》：\n「选中的原文」\n」填进输入框（chat-room.js prefillDraft，追加到没发出去的草稿后面），
// 光标在末尾，由用户自己补一句、自己点发送；【不替用户发送】。没有好友 = 提示先去 Chat 添加。
//
// ── 暂定的取舍（实现者定的，用户没看过）──
// 正文字号固定 17 px（reading.js READ_FONT_PX），没有字号调节（用户定的；浏览器缩放能调）；书架按「最近读过 / 导入时间」排；
// 章节标题的认法偏保守（reading.js isHeadingLine）。
// ═══════════════════════════════════════════════════════════════════════════
// 音乐（2026-11-29，手机 Music 应用）
// ═══════════════════════════════════════════════════════════════════════════
// 范围：手机里的一个小播放器——上传本机音频、建歌单、播放器自己写（不引库）、带歌词文件时知道唱到哪一句。
// 不登录任何音乐平台、不从网上拉歌、歌词也不会自动从网上找；不发任何模型请求、不出外网。
// 纯函数在 src/music.js（ID3v2 / LRC 解析、播放顺序、读入容错），数据层 src/ui/phone/music/music-store.js，
// 播放器 player.js（<audio> 住在 #phone 的常驻层 .ph-persist 里，所以离开应用 / 收起手机都不断），界面 music-app.js、桌面和锁屏的小条 now-bar.js。
//
// ■ 存储（IndexedDB 的键；没用过 Music 的人一个都没有；播放 / 切歌 / 改歌单只写小记录，绝不重写音频）
//   musicindex     MusicIndex = {version: 1, tracks: MusicTrack[], lists: MusicList[]}
//   musicstate     MusicState = {trackId?, listId?, pos?, mode?}   上次播放到哪（旧版本存过的 volume 读入时忽略；已没有音量调节）（当前选择；只读标签页 / 写被拒时静默不写）
//   music:<id>     音频本体 Blob（≤ 40 MB；类型取文件的 MIME，没有就按扩展名猜）
//   musicart:<id>  封面 Blob（长边 ≤ 512 的 JPEG；没有内嵌封面就没有这个键）
//   musiclrc:<id>  歌词原文 string（≤ 20 万字；没有歌词就没有这个键）
//   一首歌的「索引条目 + 音频 + 封面 + 歌词」在同一个事务里写（ui/state.js patchPhone → store.transact）：配额满时整个作废，不留半截数据；
//   删歌时索引、所有歌单、三种本体、正好记着的 musicstate.trackId 同一个事务里一起去掉。
//   整体备份（2026-11-30）：带音乐时备份是 zip，音频原样放在 music/ 里（见「整体备份的 zip 形态」）；ui/backup.js 的 isBackupKey（JSON 那一份的白名单）里仍然没有 music*。
//   「清空所有数据」删库里的全部键，音乐也在其中。
//
// ■ 类型
//   MusicTrack = {id, title, artist, album, dur: 秒(0=未知), bytes, type: MIME, cover: boolean, lyric: 0 无 | 1 纯文本 | 2 带时间戳, addedAt}
//   MusicList  = {id, name, ids: 曲目 id[]（顺序就是播放顺序）}
//     【歌曲不独立于歌单存在】没有「全部歌曲」。内置默认歌单：id = 'default'（music.js DEFAULT_LIST_ID）、名字固定「default」、永远在最前、不能删、不能改名。
//     每首歌至少在一个歌单里，一首歌可以同时在多个歌单里。读入时（normalizeMusicIndex，幂等）：默认歌单补上、名字改回 default、不在任何歌单里的歌（旧数据）归进它；
//     歌单里的 id 整理：不在曲库里的丢掉、重复的去掉。没用过 Music 的人存储里仍然一个键都没有（默认歌单只在内存里，写过索引才存下来）。
//     规矩：新添加的歌进「当前正在看的歌单」（没有 = default）；删歌单时只在这个歌单里的歌挪进 default（不删歌）；从歌单移出一首歌，它不在任何歌单里了就挪进 default；
//     在 default 里「移出」= 真的删除这首歌（界面先确认）。旧 musicstate.listId 是 'all' 或指向已删的歌单 = 第一个含这首歌的歌单，再不行 default。
//   MusicState.mode = 'seq'（顺序，放到最后停）| 'one'（单曲循环）| 'shuffle'（随机，一轮不重复）；pos 秒
//
// ■ 歌名 / 歌手 / 专辑的来源：先读文件开头的 ID3v2 标签（TIT2 / TPE1 / TALB；v2.2 / 2.3 / 2.4；Latin-1、UTF-16、UTF-8 都认，标成 Latin-1 的 UTF-8 / GBK 会猜），
//   读不到就用文件名（「歌手 - 歌名」拆开）；都可以在歌曲详情里手改。封面取 APIC（优先「封面」类型）、内嵌歌词取 USLT。
//   别的格式（m4a / ogg / flac 的标签）这一版读不到，用文件名。
// ■ 歌词：.lrc（[mm:ss.xx]，一行多个时间戳、[ti:] 等头信息、[offset:±毫秒]）和纯文本。来源只有三种：添加时同一批里同名的 .lrc、歌曲详情里选 .lrc / 粘贴、标签里的 USLT。
//   带时间戳的会滚动并高亮当前这句，点某一句跳到那里；纯文本只显示。
//
// ■ 给角色知道在听什么的接口（这次只留接口，不接进任何提示 / 请求）
//   【接进手机聊天】phone-gen.js phonePromptFor 在非自动请求里取 nowPlaying() 放进 PhonePromptArgs.nowPlaying；phone-prompt.js 在最后那条 system 末尾加
//   「（对方正在听歌：《歌名》 - 歌手，现在唱到：「歌词」。）」（没歌手 / 没歌词就省略那一段；没在播放 = 不加，请求逐字节不变）。自动请求（主动消息、约定、朋友圈、头像描述）不带。
//   player.js 导出 nowPlaying() → null | {title: string, artist: string, lyric?: string, playing: true}
//   只在正在播放（没暂停、没放完）时返回；lyric 是此刻这一句（只有带时间戳的歌词、已经唱到某句、那句不是空的才有）；artist 没有时是空字符串。纯读取，同步。
//
// ■ 写入被拒（只读标签页、停止保存之后、正在恢复备份）：能播放已有的歌；添加 / 删除 / 改歌单 / 挂歌词 / 改歌名的入口禁用并写明原因；播放位置静默不存。

// ═══════════════════════════════════════════════════════════════════════════
// 群聊（2026-11-30，手机 Chat 的「新建群聊」）
// ═══════════════════════════════════════════════════════════════════════════
// 用户定的核心：【群聊和私聊同构】——一个群整体当成「一个会话」（还是 'phonechat:<id>'），像一个有好几重人格的人。
// 存储、备份、发请求（phone-gen.js phoneReply 同一条路）、拼装、主动消息、Calendar、换头像都走私聊那一套，不另造。
// 纯逻辑 src/phone-group.js（名字、世界书去重、认说话人、提示里的固定文字、群消息并进私聊、九宫格、成员增减）、src/phone-kind.js（私聊 / 群聊的判断）；
// 存储 phone-store.js（createGroup / setGroupOptions / addGroupMembersTo / removeGroupMemberFrom / groupWorldChoices / groupCandidates / groupsAffectedByUnfriend）；
// 界面 chat/group-dialogs.js（建群、群设定、成员）、chat-room.js（成员气泡、菜单）、chat-ui.js（chatName / chatAvatarUrl / 九宫格）。
//
// ■ 数据（默认值都不写；私聊会话的存储形状、目录条目、请求在没有群时逐字节不变）
//   PhoneSession.group  {name?: 群名（一行 ≤ 40 字）, noDesc?: 卡 id[]（这些成员的角色描述不进提示）, noWi?: 钥匙[]（没勾的世界书条目）,
//                        spans?: {卡 id: [[加入, 离开|null], ...]}（毫秒；成员的「在群区间」，见下面「成员只知道自己在群里期间的消息」；默认值不写）}
//                       【有 group 对象 = 群聊】（phone-kind.js isGroupChat）；没有 group、cards 恰好一张 = 私聊（isPrivateChat）。
//                       为什么不用「cards 多于一张」：移除成员可以移到只剩一个人，它仍然是群（历史里有好几个人的话、有群设定）。
//                       以前代码里的「cards.length === 1」一律换成 isPrivateChat：一卡一私聊、朋友圈好友、日历的好友、加好友列表都不算群。
//   PhoneSession.cards  群成员（卡 id，按加入的顺序）；建群 2–9 个（GROUP_MIN_MEMBERS / GROUP_MAX_MEMBERS），只能从现在的好友（有私聊、卡还在）里选。
//   PhoneSession.intro  群里同一个字段 =「我的介绍」：建群时非空就作为第一条用户气泡发进群，之后每次进「关于我」。
//   PhoneSession.title  备注名（2026-11-30）：【只给私聊】（会话菜单「备注」），只影响界面显示（列表、标题栏、通知、日历、朋友圈、收藏），不进提示。
//                       群没有备注（用户补充：群只有一个名字 = 群名，进提示、界面也显示它；群会话上就算有 title 也不看）。
//   PhoneSession.chatAvatar   群里 = 【群头像】（角色们用换头像标记换的）；没有 = 成员头像拼的九宫格（chat-ui.js gridAvatarUrl，画成一张 PNG data URL，不存）。
//   PhoneMessage.from   群里每个 assistant 气泡的说话人（卡 id）；私聊不写。说话人不在成员里（退了群）照常显示它的名字和头像；卡删了显示「已删除的角色」。
//   PhoneIndexEntry.group / gname   群的目录条目上 group: true、gname = 群名（有才写）。
//   读入容错（phone-group.js normalizeGroup）：group 不是对象 = 私聊；noDesc 只留现在的成员；noWi 去重去空、最多 5000 个，指向不存在的条目也留着（无害）；
//     成员的卡不在了 = 这个成员不进提示，【一个成员的卡都不在才「只能看」】（phone-data.js sessionCardsMissing）。不认识的字段原样保留。
//
// ■ 建群 / 群设定（界面）
//   「+」→「新建群聊」：第一步勾好友（2–9 个）→ 第二步一页设定：群名（可空）、我的介绍（可空）、每个成员的「角色描述」勾选（默认全勾；取消 = 只剩名字）、
//   世界书条目勾选（默认全勾）。这些记在群会话上，群聊右上角「群设定」能再改（之后的请求按新的来；改群名那一次前缀断一次）。
//   世界书条目（phone-group.js worldItems）：逐成员调 books.js entriesForCard（和 RP、私聊同一个函数），去重：先按「来源钥匙」——卡自带的 'c:<卡 id>:<uid>'、
//   额外世界书的 'b:<书名>:<uid>'（同一本书的同一条）；再按内容（去掉 uid / book / displayIndex 后完全相同）。并起来的一项记着全部钥匙，勾掉时全部进 noWi。
//   条目的行为和私聊完全一样（照常按关键词触发、深度位置照旧）；没勾的永远不参与。新出现的条目（书里新加的、新成员带来的）默认参与。
//   书改名后钥匙变了 = 那一条又变成勾着（暂定；世界书没有稳定的 id，只能用书名，已知局限）。
//   保存群设定时「没勾的集合」= (旧的 − 这次列表里出现过的全部钥匙) ∪ 这次勾掉的（phone-group.js mergeOffKeys；noDesc 同理）：这次没出现在列表里的条目
//   （那本书暂时停用 / 改了范围 / 解绑、成员的卡关了自带世界书或被删）以前取消过的状态原样保留，书恢复后它仍然不参与；取条目列表出错时不改 noWi。
//   成员：右上角「成员」里移除（以前说的话留着）/ 从好友里加人（最多 9 个）。移除最后一个 = 先确认、再删除群聊。
//   删好友（这张卡最后一个私聊被删）：同一个事务里把它从所有群里移除；只剩它一个的群一起删掉（连同图、给这个群的日历事项）；确认框里先说。
//   删卡：群不动（这个成员不再进提示，见上）。
//
// ■ 提示（phone-prompt.js buildPhonePrompt 的 args.group；phone-gen.js phonePromptFor 准备）
//   第一条 system =
//     「这是手机聊天软件里的一个群聊。这个群聊现在叫「<群名>」。群里除了<我>，还有：A、B、C。」（没起群名就不写名字那句）
//     +「你同时扮演这几位群成员……每个人只知道自己设定里该知道的事……」
//     +（有群头像描述时）「现在的群头像：<描述>」
//     + 每个勾了描述的成员一段「关于<名字>：\n<description>\n<personality>\n\n<scenario>」（宏按【这个成员】替换：{{char}} = 它的名字）
//     +「关于<我>：\n<网名 / 签名 / 头像描述 / 我的介绍>」（都没有就不写这段）
//     + 世界书（位置 0–3，同私聊）
//     + 群格式（phone-group.js groupFormatText，代替预设的 format——那段写着「不在前面写名字」）：
//       「像真人在群里发消息那样回：口语、简短、自然。每条消息单独占一行，开头写说话人的名字和冒号，比如「A：好啊」。这一轮谁想说就谁说，不用每个人都说，
//         一个人也可以连着发几条；所有人加起来一次最多 N 条。发表情、发图片这类单独一行的标记，前面也照样写说话人的名字。
//         不写动作、神态、心理描写和旁白，不加引号，不替<我>说话。
//         只输出聊天消息本身：……（同私聊第三行）」
//       N = groupMaxBubbles(预设的 maxBubbles) = maxBubbles × 2（2026-12-15 起不再封顶 12；预设 null = 不限 → null，格式里写「条数不限」）
//     + 搜图规则、日历规则（同私聊）、换头像规则【群版】（phone-avatar.js groupAvatarRule：换的是群头像，「换回」= 九宫格）、表情提示（同私聊）。
//   {{char}} 在群一级的文字（世界书条目、表情提示）里 = 成员名字用顿号连起来；{{description}} 等群一级是空的。
//   前缀稳定：同一个群、设定（群名、成员、勾选、群头像描述）不变时第一条 system 逐字节相同；自动请求和平时的第一条 system 一致（fixedRules 带 group）。
//   历史：成员说的话在 assistant 消息里写成「名字：内容」一行一条（相邻的合成一条）；用户的照旧。名字 = memberLabels（卡名；重名的第二个起加「（2）」）。
//   世界书扫描用勾选后的条目集合；群不带朋友圈动态，也不带任何私聊内容。
//
// ■ 回复：说话人归属（phone-reply.js splitReply 的 members / lastSpeaker / userName）
//   一次请求，模型自己决定这一轮谁开口。每行先认开头的「名字：」（全角半角冒号都认；名字可以被 ** ** 或【】包着；按名字从长到短试，
//   名字是别人前缀、名字里带冒号都认得对；只认当前成员）。认出来 = 当前说话人，去掉前缀后照私聊的规矩切（表情、[图片:…]、日历 / 换头像标记照常）。
//   认不出名字的行 → 归给这一批里上一个说话的人；这一批第一行就认不出 → 会话里最近说过话、还是成员的那位 → 再没有 → 第一个成员。
//   模型替用户说话的行（「<我的名字>：……」）整行丢掉。@某人不单独发请求，只是用户文字的一部分。
//   流式中没写完的那行也认说话人（pendingFrom），「正在输入」画在那个人头上。
//
// ■ 群消息进成员的私聊（用户定的「带吧」）
//   某个成员的私聊请求里，它【在群期间】的那些群消息并进时间线：一行一条「[群聊 <群名>] <谁>：<内容>」（谁 = 它自己「我」、用户 = 发给模型的「我」的名字、
//   别的成员 = 卡名）。群没起名：「[群聊] …」，第二个没起名的群起「[群聊 2]」「[群聊 3]」（按建群顺序，排的是手机里全部没起名的群，不看谁在群里，phone-group.js unnamedGroupLabels），
//   所以加人 / 移人不会改任何旧行。会改旧行的只有：给群起名 / 改名、删掉更早建的没起名的群、说话人的卡改名或被删（卡名是现读的）。和私聊气泡、朋友圈动态按时间排；同朋友圈事件：文字只由这条消息决定、相邻的合成一条 system、不参与世界书扫描。
//   条数：群消息另取最后「保留气泡数」条（和私聊自己的气泡分开计数），超了丢最老的群消息。私聊的内容不进群。没有任何群时私聊请求逐字节不变。
//   私聊回复里模型照抄的「[群聊 …」「[群聊]」行不变成气泡。
//   【成员只知道自己在群里期间的消息】（像真实的群）：group.spans 记每个「不是从建群起一直在」的成员的在群区间（毫秒，[加入, 离开)，离开 null = 还在）：
//   建群时的成员 = 从头到现在，不写；加人时新增一段 [now, null]；移人时合上最后一段（没有记录就补 [0, now]）；再加回来再加一段。没有 spans 的老群 = 现成员从头就在。
//   并进某成员私聊的群消息只取时间落在它在群区间里的：新成员看不到进群之前的；被移出后新消息看不到、自己在群期间的仍记得；再加回来中间那段看不到。群自己的请求不受影响（历史是全部）。
//   备份恢复时 spans 的键按卡 id 换算（phone-backup.js mapGroup）。
//   目录是缓存、以会话记录为准：启动时对「可疑」的目录条目（没群标记且 cards 不是一张 / 同一张卡两个以上没标记的单卡条目）读会话记录，记录上有 group 就补回标记（phone-store.js repairGroupFlags）。
//   一次回复气泡超过上限时多出来的并进最后一个气泡，算最后一个被并进去的行的说话人；speakerOf 半角全角括号都认（「阿明(2)：」）。
//
// ■ 主动消息 / Calendar / 朋友圈
//   主动消息：群当成一个普通会话加入同一个轮换、【共用每日次数】（PhoneRecord.auto.daily），资格规则照旧按会话算（开关 autoMsg、4 小时、连着 2 批没回）。
//     群也有自己的「主动消息」开关（会话菜单）。轮到群时由模型决定谁开口。
//   Calendar：群里订的事 = 和这个群约的，事项的对象写成 'g:<会话 id>'（phone-kind.js groupTarget）；到点在群里提（同私聊的触发规则，每个对象每次检查最多一次）。
//     「所有好友」【不包含群】（eventFor）；Calendar 页「给谁」里能单独勾群（显示群名和群头像）。删群时给它的事项去掉。
//     备份恢复：群会话换新 id，planPhoneImport 给出「备份会话 id → 本机会话 id」（重复的映射到本机那个），日历里的 'g:' 按它换算；映射不到的原样（对不上任何群、不触发）。判重照旧（给谁换算后）。
//   朋友圈：群不是朋友圈里的角色，不参与（成员各自作为好友照旧参与）。
//   【每日上界不变】：主动消息每天最多 auto.daily 次（群和私聊合计，默认 5，另有下限 dailyMin 默认 2）；日历每次检查 ≤ min(对象数, 10) 次（多了几个群就多几个对象，仍受硬顶 10）；朋友圈不变。
//
// ■ 备份 / 恢复：群就是会话，跟着会话的路走（phone-backup.js）。
//   判重签名 = canonical([cards（换算后）, messages 的 {role, content, at, from（换算后）}, 'group'])（多一个 'group' 标记，只剩一个成员的群不会和那张卡的私聊撞）；
//   群名、勾选不算内容。新加的群：cards / from 照私聊的规矩换算（映射不到的原样 = 那个成员的卡不在本机 = 不进提示；一个都不剩的群只能看），
//   group.noDesc 和 noWi 里卡自带那种钥匙（'c:<卡 id>:…'）里的卡 id 一起换算。
//
// ■ 其它照私聊：发图（只看一次）、发网址、听歌、清空聊天记录、「删除群聊」、收藏（收藏页小标题显示群名，每条写说话人）、重新生成、未读和通知（标题群名，内容「谁：…」）、拼装。
//   群头像的描述（chatAvatar.desc）进开头那段「现在的群头像：…」。

// ═════════════════════════════ 后退键（层栈）（2026-12-01，src/ui/nav-history.js） ═════════════════════════════
//
// 浏览器 / 安卓系统的「后退」（和主屏幕应用里的返回手势）= 关掉最上面那一层界面。网址永远不变（不加 hash、不改路径）。
//
// ■ 机制：每打开一层界面压一条历史条目 history.pushState({stNav: 本次页面的随机号, stLayer: 第几层}, '')；
//   用户后退 → popstate → 关最上面的层，直到层数 == 新条目的 stLayer（一次跳过好几条就关好几层）。
//   不是本次页面压的条目（刷新前留下的、直通卡脚本自己压的、页面原本那一条、state 不认识的）一律当第 0 层。
//   界面自己关了一层（返回按钮、遮罩、Esc、选了存档收起手机……）→ history.go(-差) 把多出来的条目退掉；退的途中不再发别的历史操作，
//   自己 go() 引起的 popstate 不当成用户后退。条目之间没有区别，只对「层数」这一个数。
//
// ■ 登记方式（nav-history.js 不导入任何模块，别人来调它）：
//   pushLayer(close, {id}) → {done()}：开的时候登记、自己关的时候 done()。窄屏抽屉（drawer.js）、手机里的小菜单（chat-ui.js popupMenu）。
//   defineLayerGroup(名字, derive) → refresh()：一组层由状态算出来（[{id, close}]，从下到上），状态变了调 refresh()，按 id 比、只增删变了的。
//     'phone'（phone.js navLayers）：app:<应用> → settings:<页> / 各应用 onAppLayers 登记的下一级 → <应用>:photo（看大图）；手机开着本身不算层；
//     'overlay'（app.js initBackKey）：<body> 下每个 .bk-overlay（恢复遮罩除外）一层，MutationObserver 盯着增删。
//   某层的 close 没关成时，后退之后各组重算一遍会把它补回来（历史也补回来）。
//
// ■ 哪些算一层、后退做什么（close 都是现成的「返回 / 取消」处理函数，不另写一套）：
//   窄屏抽屉 → 收起；手机开着本身不算层：锁屏、桌面都是根，停在那里按后退 = 离开页面（2026-12-02 用户定的；启动锁屏也就不算层）；
//   应用 → 回桌面；Settings 下一页 → 回菜单；Chat：会话 / 发朋友圈页 / 日历编辑页 / Me 子页 → 标题栏返回（各一层），看大图 → 关；
//   Reading：阅读 / 摘抄页 → 回书架，目录 → 关目录；Music：不在曲库首页 → 那一屏的返回（连着进几屏也只算一层），选择模式 → 取消；
//   Meetup：写卡页 → 返回，挑对比 / 对比视图 → 回写卡页；手机小菜单 → 关（什么都不选）；页内弹框 → 在遮罩上按一下 = 取消（绝不是确认）。
//   Clippings 没有下一级。
//
// ■ 'rp' 层（2026-12-02，用户真机试过后定的；phone.js closePhoneToHome）：在 Meetup 里选了存档（点存档——含点的就是当前存档、「新对话」、
//   导入聊天记录切到新存档）收起手机之后，RP 聊天页上后退 = 打开手机回到 Meetup 的卡 / 存档列表（展开状态保留，写卡页不停留；
//   走现成的带目标打开，没解锁也直接进）。只有真从 Meetup 里进的才压（拖文件导入等别的路径进 RP 不压，刷新后也没有，后退照旧离开页面）。
//   手机这一组层随收起退掉、rp 压上，所以历史不会越堆越多；连着进不同存档也一样（回到 Meetup 时 rp 已出栈，再进再压）。
//   之后叠在 RP 页上的抽屉、弹框在它上面，后退先关它们。用户以别的方式回到手机（点手机图标仍是桌面 / 锁屏、通知、跳转）时 rp 作废：
//   它退掉（停在桌面 / 锁屏就是 0 层，再后退离开页面），不会被弹回 Meetup。rp 的后退打开 Meetup 后层栈只有 app:meetup：再后退回桌面，再后退离开。
// ■ 拦截（setBackBlocker，app.js）：恢复备份的遮罩、正在干活的弹框（aria-busy）、首次指引开着时，后退不关任何东西，把历史补回去。
// ■ 根层（没有任何层）时后退 = 浏览器默认（离开页面 / 退出主屏幕应用），不拦。
// ■ 前进：被关掉的层不重开；前进到一条已经没有对应层的条目时直接退回去（看起来什么都没发生）。
// ■ 刷新：界面回到初始状态，残留条目当第 0 层，后退时什么都不关（浏览器可能会重新载入页面，那是它的行为）。
// ■ 后退只关界面，不额外写数据（生成中、只读标签页里也一样；写卡页的返回本来就会把攒着的开场白改动写下去，后退同它）。
// ■ 加新的一层：能由状态算出来的，在 phone.js 的 onAppLayers 里登记、状态变了调 phoneNavChanged()；零散的开 / 关就用 pushLayer + done()。
//   挂在 <body> 上的 .bk-overlay 弹框自动算，不用管。

// ───────────────────────────── 2026-12 补记：手机这一路 12-03 ~ 12-05 加的契约（上面各节里和这里冲突的，以这里为准） ─────────────────────────────
//
// 这一大节是按代码现在的样子补的（原来这些改动只写在 docs/NOTES.md 里，types.js 落后了）。每一条都先读了代码；细节和测试清单仍以 docs/NOTES.md 对应小节为准。
// 凡是新增字段，规矩同全文件：默认值不写字段、读入时坏数据只丢那个字段（不让手机打不开、不清别的东西）、不认识的字段原样保留。
//
// ■ A. PhoneRecord 上多了什么（phone-data.js normalizePhoneRecord，RECORD_KNOWN）
//   presets / defaultPresetId：聊天预设成了【预设库】（见下面 B）。
//   rules?: {sticker?, transfer?, takeout?, appoint?, avatar?, moment?, member?, webImage?, webPage?: false}
//       「规则」九个开关（phone-data.js ALL_RULE_IDS）。【只写关掉的】，全开 = 没有这个字段；只认值恰好是 false 的项（normalizeChatRules）。
//       读用 phone-data.js ruleOn(record, id)，写走 phone-store.js setChatRule(id, on)，界面在 Me →「聊天设置」最下面「规则」一节（每条一行：名字 + 开关 + 可展开的只读规则原文，文字不能改）。
//       关掉一条的效果：① 第一条 system 里不拼那句（平时和所有自动请求一致，缓存前缀照旧相同）；② 对应的隐藏标记【不执行】（转账 [收款]、外卖 [收到外卖]、记日程的约定标记、
//       换头像标记、[朋友圈点赞…] / [朋友圈评论…]、出入群标记；执行判断在 phone-gen.js）；webImage / webPage 关 = 不搜图 / 不抓网页；③ 显示层不变（splitReply 照旧把隐藏标记行去掉）。
//       表情（sticker）关 = 调用方给 buildPhonePrompt 的 stickers 传 []（不发清单和写法）。
//       为什么放全局、不放预设：有了多套预设之后，切预设不该让这些开关跟着变——它们是「程序认不认这种写法」，和角色怎么说话无关。
//       旧数据（开关写在 'default' 预设的 stickers / webImage / webPage / rules 上，2026-12-05 以前）读入时一次性搬过来（legacyRulesFrom；记录上还没有 rules 才搬），
//       搬完预设对象上不再有这些键（读到就丢，不当未知字段保留）。【算「设置」】：进整体备份（PhoneBackup.rules）、恢复到已有数据时并进那句「是否应用备份中的设置」的问话。
//   defaultPresetId?: string   全局默认用哪一套聊天预设。默认 'default' 时不写；指向的那套不在库里 = 丢掉（= 'default'）。【设置】，同上进备份和那句问话。
//   auto / autoUsage：见下面 H。
//   （PhoneRecord 的 presets 里仍然只放「有正文的预设」；'default' 没改过时不在数组里，用内置常量。）
//
// ■ B. 聊天预设库（纯逻辑 phone-presets.js；读写 phone-store.js；界面 Me →「聊天预设」me-preset.js + 会话菜单「聊天预设」chat-room.js openPresetPanel）
//   - 库 = PhoneRecord.presets（包括用户新建 / 复制 / 导入的）+ 内置的 'default'（「默认聊天预设」，不能删，可以「恢复出厂」= 删掉存下来的那一项）。不和 RP 预设（酒馆格式）互通。
//   - 解析链（phone-data.js resolvePreset / effectivePresetId / globalPresetId）：会话的 presetId（在库里，或是 'default'）→ 全局默认 PhoneRecord.defaultPresetId → 'default'。
//     会话上写了 presetId 但那套已经不在了 = 当作没写（读入时不清）。所有拼提示的地方（平时请求、主动消息、日历、成员变动后的接话、朋友圈三种、「拼装」只读页）
//     都经 phone-gen.js phonePromptFor(session) 取预设：同一个会话永远拿到同一套，所以平时 / 自动请求的第一条 system 仍然逐字节一致。
//   - 删除（deleteChatPreset → phone-presets.js deletePresetPlan）一个事务全成或全不成：从库里去掉；它是全局默认 → 全局默认改回 'default'；会话上 presetId 指着它的 → 清掉。
//     「设为全局默认」只改 defaultPresetId，【不清】任何会话自己选的 presetId。
//   - 单独导出 / 导入：{type: 'smalltalk-phone-preset', version: 1, name, preset: 正文字段}，正文字段只有 PRESET_BODY_KEYS = system, traits, format, maxBubbles, history, contextTokens, timeHint, params
//     （没有 id / 时间 / 连接信息）；只认这个 type + version，别的（酒馆预设、RP 预设、表情包文件、坏 JSON）一律拒收；文件 ≤ 1 MB；导入时同名同内容跳过、同名不同内容自动加「 (2)」。
//   - 备份：预设库算【内容】（恢复时并集；判重看内容签名 phone-backup.js chatPresetSig）；全局默认 id 和九个开关算【设置】。
//   - 「默认聊天预设」的出厂内容里 stickerHint / stickers 没有了：表情提示是固定常量 phone-data.js STICKER_HINT（只认 {{stickers}}），开关在 rules.sticker；预设上读到旧的 stickers / stickerHint 就丢。
//
// ■ C. ChatPreset.traits（「性子和习惯」，2026-12-03）
//   string，默认 DEFAULT_TRAITS 三段：按设定判断自己懂多少（不全知全能）/ 有自己的脾气和底线（要求不必有求必应）/ 留意时间（隔了多久、聊天记录里的「—— 过了多久 · 日期时间 ——」分隔行不是消息）。
//   拼法（phone-prompt.js）：紧跟在开头那段 system 后面；私聊过宏（{{char}} 等）、群聊原样（群里是多个角色，所以默认文字不写 {{char}} / {{user}}，说「你」和「对方」）；空串 = 用户清空了，尊重，不拼；缺 / 不是字符串 = 默认。
//   system 的默认回到只有框架；LEGACY_SYSTEMS 里是以前出过厂的三版原文，存下来的 system 恰好等于其中之一 = 没改过，读入时换成新默认（traits 另拿默认）；LEGACY_FORMATS 同理（format 改成「按需发、别每次发满」的说法）。
//   分工（用户定的）：角色的性子 / 习惯归预设（用户看得见、改得了）；写约定、换头像这类「程序调用」的标记才归固定规则（fixedRules）。TIME_RULE / WILL_RULE 已删。`timeHint` 只管历史里的时间分隔行和最后一条 system 里的「现在是…」「这次对方隔了多久才回」（2026-12-15 起管得更多，见末尾「补记：跟随现实时间」）。
//
// ■ D. PhoneSession.myName（「我的姓名」，2026-12-03；私聊群聊一样）
//   string，去首尾空白、最长 MY_NAME_MAX（30）字；空 = 不写；非字符串 = 没有（phone-data.js cleanMyName）。随会话进备份（SESSION_KNOWN，不新增存储键）。
//   设置处：添加朋友页、建群页第二步、会话菜单「我的姓名和介绍」（一次写入同时存 myName 和 intro：setSessionOptions）。
//   提示：phonePersona(profile, intro, {myName}) 设了姓名时，所有指代用户的名字（{{user}}、群里用户发言行的前缀、朋友圈 / 群消息事件里的称呼）改用姓名，
//   描述里「网名：A」那一行换成一句稳定的说明（网名只是显示名，怎么称呼由角色按关系定）；没设 = 提示逐字节不变。界面（会话列表、气泡、朋友圈）仍显示网名。
//   PhoneSession.presetId：2026-12-05 起「没有 = 跟全局默认」；'default' 是一个明确的选择，也照留（全局默认换成别的套后，会话可以单独选回默认），所以读入时任何非空字符串都留着（phone-data.js normalizeSession）。
//
// ■ E. PhoneMessage 上的可选字段（MESSAGE_KNOWN；都默认不写）
//   from?        说话人（卡 id）。单聊不写；群聊的 assistant 气泡写。
//   received?    number（领取 / 确认时间，毫秒，有限正数）。只在转账气泡或外卖气泡上认（其它消息上读到就丢）。没领 = 不写。随会话进备份。
//   pic?         string（http(s) 网址，cleanStickerUrl 清洗）。只在外卖气泡上认：卡片画出来时搜到的配图网址，只写一次（phone-store.js setTakeoutPic）、不进提示、加载失败不重搜。
//   picNone?     true（2026-12-12）。只在外卖气泡上、而且没有 pic 时认：这条外卖的配图「搜过了、没有」（搜到 0 张或网络错误都算），之后只显示默认图标、不再发任何搜图请求
//                （用户定的「就搜那一次」；同 [图片:…] 没搜到时 webimg 只留关键词）。setTakeoutPic(id, msgId, null) 写；已有 pic / picNone 的不再改。默认不写；随会话进备份；不进提示。
//                每条外卖一辈子只搜一次：用户的单在下单那一刻，角色的单和没有这两个字段的旧消息在第一次画出来时（chat-room.js takeoutPicOnce）；只读 / 停止保存 / 正在恢复、
//                卡删了的会话、webImage 规则关着 = 不搜不写（之后能写 / 打开规则了，没搜过的那条还能搜那一次）。
//   unseen?      string[]（消息 id）。只在 assistant 气泡上认：这批回复的请求发出去之后、写回之前，用户新写进会话的消息 id（请求里没有它们）。
//                「这条用户消息是否已被回过」（发图「模型只看一次」、发网址「只附一次」）统一走 phone-queue.js freshUserMessages；有没看到的消息时最后一条 system 加 lateMessagesNote。
//   notice?      {kind: 'join'|'removed'|'apply'|'left', cards: 卡 id[]}。只在 role 'system' 的消息上认（群通知条，见 I）。
//   auto? / gen? / image? / webimg? / sticker?：见前面各节。
//
// ■ F. 转账和外卖气泡（都只是「一行原文 + 状态」，没有真的钱 / 订单）
//   转账（纯函数 phone-transfer.js）：整条消息就是一行 [转账:金额] 或 [转账:金额 备注]（括号 / 冒号半角全角、【】、¥ / ￥ 都认）；金额 > 0、≤ 9999999、最多两位小数，备注 ≤ 30 字；不合法 = 普通文字。
//     对方发的：点卡片 = 领取（receiveTransfer，写 received，不发请求）；我发的：角色回复里单独一行隐藏标记 [收款] = 把会话里最近一条还没领、我发的转账标成已领，和气泡在同一次 appendReply 写入里。
//     发给模型的历史：没领 = 原文，已领 = 原文 +「（已收款）」。固定规则 TRANSFER_RULE（rules.transfer 开着才拼）。[收款] 只在平时的请求和重新生成里执行（自动请求、接话请求不执行），只看这次请求【看到了】的用户消息。
//   外卖（纯函数 phone-takeout.js）：[外卖:物品及数量|金额|多久送达（分钟）|备注]，括号 / 冒号 / 竖线半角全角都认。物品是一个字符串（≤ 40 字）；金额同转账（可为空：解析结果就没有 amount）；
//     分钟可省 = 30，写了必须是 1–600 的整数，否则整行当普通文字；备注 ≤ 30 字。最后可以再加一段「到付」：解析结果多一个 cod: true（货到付款，由收的人付钱；没写就没有这个键）。
//     送达时刻 = 气泡 at + 分钟（【现算，不存】）；到点后才能确认收到（复用 received；receiveTakeout 里核对到点）；角色确认用隐藏标记 [收到外卖]：只对这次请求看到了的、我发的、已到点的、最早一单，
//     同一次 appendReply 写入里标记（withTakeoutReceipt）。发给模型：原样一行，已确认的后面加「（已收到）」；不写「配送中 / 已送达」这类随时间变的状态（会破提示缓存）。
//     规则文字 TAKEOUT_RULE（rules.takeout）；图用 web-image.js searchWebImage 在卡片画出来时现搜（webImage 关着不搜，搜不到用默认图标）。用户下单表单 takeout-form：
//     2026-12-12 起物品是一个表格（data-fk takeout-table，表头「购买物品 / 单价 / 个数」只一次，行 takeout-row，最多 TAKEOUT_ROWS_MAX 行）：最后一行回车 = 加一行、
//     别的行回车 = 下一行同一栏、空行（名字和单价都空）不算、空行的物品格里退格 = 删行；没有「＋」、表单里不显示合计（合计程序按分算，只在发出去的卡片上显示）；个数空 = 1。
//     「闪送」（5–9 分钟随机）/「常规」（20–30 分钟随机）两个单选，下单时随机取分钟；底部「到付」。
//     用户下的单（2026-12-12）：发出去那一刻（chat-room.js doTakeout）就按同一套搜图（takeoutPicFor，和卡片画出来时共用按关键词的缓存，不多发搜图请求）并记进 pic，
//     不再只靠「卡片画出来时」记（以前用户下完单马上离开 / 那次重画被顶掉时可能只显示没记下）。
//   详情（2026-12-12）：点转账 / 外卖卡片 = 页内弹框（dialog.js askChoice，chat-transfer-detail / chat-takeout-detail，一个「关闭」chat-detail-close，后退键关）；
//     能领取 / 确认收到的那一下仍是领取 / 确认（不开详情）。转账：金额、谁给谁、备注全文、支付方式（亲属卡）、状态、时间；外卖：店名（狐偷吃外卖）、每一项、合计、备注、下单 / 收货人、状态、时间。
//     配图（2026-12-09）：物品挨个试、搜到就停（phone-takeout.js takeoutSearchNames：每样洗掉数量 / 单价 / 单位 / 符号，去重，最多 TAKEOUT_PIC_TRIES = 4 样）；同一关键词页面这次打开期间只搜一次，搜到的记进 pic。
//   「+」面板（chat-room.js MORE_ITEMS，一项一条）：输入框左边只有一个「+」，展开后格子 表情 / 图片 / 转账 / 外卖；面板不进后退层栈。
//
// ■ F2. 亲属卡（2026-12-09，彩蛋；纯函数在 phone-transfer.js 末尾）
//   和换头像一样是角色自己触发的隐藏机制：界面上没有绑定按钮、没有任何提示，「规则」页不单列（KIN_RULE 由 fixedRules 拼在私聊的 TRANSFER_RULE 后面，跟着 rules.transfer）。
//   PhoneSession.kinCard?   number（绑定时间，毫秒）。只在私聊上认有限正数，坏了 / 群 = 没绑；默认不写。随会话进整体备份（会话本来就整份进）。
//     角色回复里【单独一行】[绑定亲属卡] → 记上（已绑着不改时间），[解绑亲属卡] → 去掉；和气泡同一次 appendReply 写（kin 参数），只有标记没有气泡也写。
//     只在私聊、平时的请求和重新生成里执行；自动请求、接话请求不执行；群聊里这两行照样去掉不显示、不记（splitReply 只在私聊给 kin）。
//   PhoneMessage.payBy?     string（卡主的卡 id）。只在用户发的转账气泡上认：这笔转账用了谁的亲属卡（转账弹框「支付方式」下拉选的）。
//     卡片上多一小行「X的亲属卡支付」（X 优先用备注名），点开卡片的详情里写「由 X 的亲属卡支付」——【只给用户自己的界面】。
//     2026-12-12 起（用户定的「亲属卡支付对两头都是遮住的」）：payBy【不进任何发给模型的内容】——收款方（私聊 / 群里所有成员）看到的就是一笔普通的用户转账，
//       不出现「亲属卡」、不出现 X（以前历史里加的「（用X的亲属卡支付）」已删，已有会话的历史文字因此变短一截，提示缓存断一次）。
//     恢复备份时 payBy 不跟着卡 id 换算（phone-backup.js 没动）：对不上时显示 / 提示里只写「亲属卡支付」。
//   PhoneMessage.kinpay?    true。只在 role 'system' 上认：卡主私聊里的扣款通知（content = 「您的亲属卡已扣款 52.00 元」，2026-12-12 起只有金额：卡主不知道付给了谁、备注是什么）。
//     2026-12-12 以前写进去的 content 带「（转给 阿强）」：【不迁移】，显示和发送时一律按 phone-transfer.js kinPayNoticeShown 现算（只留金额）。
//     界面上是居中的灰字条（data-fk bub-kinpay:<i>）；发给模型的历史里是一行「[亲属卡通知] 您的亲属卡已扣款 52.00 元」（kinPayPromptLine，同群通知的做法，相邻的 system 行合成一条）；
//     平时的请求和自动请求走同一个 buildPhonePrompt，这一行逐字节相同。目录的「最后一条」不算它。
//   用亲属卡转账（chat-room.js doTransfer）：当前会话照常发转账（带 payBy）→ appendKinNotice 往卡主私聊写通知 → startReply(当前) → startReply(卡主)（排进发送队列）。
//     用户定的口径：等于用户同时发了两条消息，【不算自动请求】——不计每日次数、不受自动消息开关管、隐藏标记照常执行。卡主 = 当前会话时通知也写在这里、只发一次请求。
//     卡主那次请求：会话最后一条是扣款通知时最后一条 system 加 kinPayNote（没有别的新消息时允许只回 [不发]，phoneReply 返回 skipped、不算出错）。绑着时最后一条 system 另加 KIN_BOUND_NOTE。
//     下拉里只列卡主私聊还在、卡没删的；群聊里也能选，通知仍去卡主的私聊。外卖下单不加亲属卡。
//
// ■ F3. 关联存档（2026-12-09，纯函数在 phone-link.js）
//   PhoneSession.groupMem?  false = 这个私聊的「群聊记忆」关了（会话菜单 room-groupmem；私聊请求不并入这个角色所在群的群消息）。只有严格 false 才写，默认开 = 不写；群会话上一律不写；随会话进整体备份。
//   PhoneSession.rpChat?    string（这张卡的一个 RP 存档 id）。只在私聊上认非空字符串（≤ 200 字），群 / 坏了 = 没关联；默认不写。随会话进整体备份。
//     入口：会话菜单「关联存档」（room-link → chat-link-dialog）、「添加朋友」页（friend-link）；列表从存档目录 'index:<cardId>' 读名字（phone-store.js rpChatChoices），不读整份存档。
//     关联后：每次请求（平时 + 自动）的【最后一条 system】里、预设的后置条目之后、时间那句之前带一段 RP 记忆（buildPhonePrompt args.rpMemory = linkedMemoryNote）：
//       那个存档已有的摘要（每轮回复的 memory、已换上的合并段 memoryMerged.text，按时间顺序；「-」不算；隐藏着的回复的摘要不算、成员全隐藏的合并段不算——和 RP 那边同一个规矩，memory-fold.js memoryWithheld / segmentWithheld），从最新往前凑、超过 LINK_MEMORY_MAX（3000 字）丢最老的。
//       不发任何额外请求、不新做摘要；没有摘要 = 不带（选择那里一行小字说明）。第一条 system 和历史逐字节不变（提示缓存）。
//     读存档（phone-gen.js linkedMemoryFor，只在发请求 / 打开拼装 / 在选择里点选时读，只读）：当前开着的存档用 state.chat，别的 store.get(chatKey) 读上次落盘的。
//       记的存档不在了（记录读出来是空的）= 当作没关联，phonePromptFor 顺手 setSessionOptions({rpChat: null}) 清掉；读存储出错不清。
//     恢复备份：planBackupImport 把每张卡的存档 id 映射汇总成 maps.chats（'备份卡id\n备份存档id' → {cardId, chatId} 导入后的；判重复的指向本机已有那个），
//       ui/backup.js 当 chatIdMap 传给 planPhoneImport：新加进来的私聊按它换算 rpChat；不在映射里（存档没进备份 / 被跳过）或换算后的卡对不上 = 去掉。本机已有的会话不动。
//
// ■ F4. 拍一拍（2026-12-09，彩蛋；纯函数在 phone-pat.js）
//   PhoneMessage.pat?       {from: 'me'|卡id, to: 'me'|卡id, suffix?: string}，恰好一边是 'me'；只在 role 'system' 上认，坏了 = 普通灰字。content = 写入那一刻的显示文字（给旧页面）。
//   PhoneMessage.quote?     {id: string, role: 'user'|'assistant', from?: string, text: string}（2026-12-15，引用消息，见下面「补记：引用消息」）。只在 user / assistant 的文字气泡上；读入清洗 phone-quote.js normalizeQuote，形状不对 = 丢掉 quote、消息留着。
//   PhoneMessage.forward?   {from: string, items: {role: 'user'|'char', name: string, text: string}[]}（2026-12-15，转发聊天记录，见下面「补记：转发聊天记录」）。只在 user 消息上（content 是空串）；读入清洗 phone-forward.js normalizeForward，形状不对 = 丢掉 forward、消息留着。
//     显示：居中的小灰条（.ph-bub-sys.ph-bub-notice.ph-bub-pat，data-fk bub-pat:<i>），文字按现在的名字现拼（patText：「你拍了拍 小雨的脑袋」/「小雨 拍了拍你的肩膀」）。
//     发给模型：历史里一行「[拍一拍通知] 阿明拍了拍你的脑袋」（patPromptLine；同群通知，当 system 行、相邻的合成一条、算进保留气泡数）；没有拍一拍时历史逐字节不变。目录的「最后一条」算它。
//     恢复备份：from / to 里的卡 id 跟着换算。
//   用户拍：聊天室里双击对方头像（群里双击成员头像，只认还在群里的；data-fk chat-pat-av）→ phone-store.js patFriend 写一条。私聊带角色的后缀，群里不带。
//     2026-12-12 起（用户定的：拍一拍像发了一条消息，对方会收到、可以回应；以前「不发请求」是怕双击误触花额度）：写完后 chat-room.js schedulePatSend
//     停手 PAT_SEND_DELAY（1.5 秒）再 startReply——【算亲手发的】（不是自动请求：不计每日次数、不受自动消息开关管、隐藏标记照常执行、没有总超时），
//     忙就进 replyQueue（和连续发的消息合成一项）；连拍几下只发一次；这期间用户点了发送 / 重试 / 排着的那次发出 = 不另发（那次看得到通知条）；
//     清空 / 删会话 / 恢复备份时攒着的作废；到点时只读 / 模型没配好 = 不发（通知条留着）。私聊群聊一样。
//     那次请求：会话最后一条是「用户拍别人」的通知时，最后一条 system 加 PhonePromptArgs.patNote（phone-pat.js patReplyNote；群里点名被拍的成员），
//     没有别的新消息时允许只回 [不发]（phonePromptFor 返回 patSkip → phoneReply 返回 skipped、不算出错，同 kinSkip）。第一条 system 和历史不动。
//   角色拍：回复里单独一行 [拍一拍] → 一条 {from: 卡id, to: 'me', suffix: 我的后缀}，写在这批新气泡的最前面（只有标记 = 接在末尾）；群里由说这一行的成员拍。
//     [拍一拍后缀:…] → PhoneSession.patSuffix?（string ≤ 20 字，只在私聊；'' = 清掉）。两个标记都只在平时的请求和重新生成里执行，自动请求 / 接话请求不执行；
//     重新生成时被换掉的那批前面已经有同一个人拍过的，不再拍（alreadyPatted）。
//   我的后缀：PhoneRecord.profile.patSuffix?（string ≤ 20 字，Me →「聊天设置」→「拍一拍」，data-fk me-pat-suffix）。跟着个人资料走（设置，进备份，profileChanged 也比它），不进「关于我」。
//   规则：PAT_RULE / GROUP_PAT_RULE（fixedRules 的 patRule，排在朋友圈规则后面），【无条件】拼，不跟任何开关、「规则」页不单列；平时 / 自动请求一样。
//
// ■ G. 表情的 folder / url（PhoneStickerMeta；phone-data.js STICKER_KNOWN）
//   folder?   string，一层，最长 30 字；没有 = 未分组（空 / 恰好是「未分组」都当没有）。【没有文件夹表】，文件夹由表情现算，空文件夹不存在；不进提示；恢复时「算重复」只比图 / url，不比 folder。
//   url?      string，只认 http(s)、≤ 2000 字（cleanStickerUrl）。【有 url 的表情没有本机图】（从「名字:网址」列表导入的：.json / .txt / .docx，src/sticker-import.js 纯解析，不下载、不存图，显示时从网址加载，
//             referrerPolicy no-referrer、loading lazy）；没有 url 的就是本机图（'phoneimg:<id>'）。取图的唯一入口 phone-store.js loadStickerImg。备份 / 导出里 url 表情只带 {name, folder?, url}、不带图，恢复按 url 去重。
//   desc 已经没有了：读入时丢掉（STICKER_KNOWN 里留着它就是为了丢它）；旧备份 / 旧表情包文件里带 desc 的照常恢复、只是不读。发给模型的永远只有名字。
//   单独导出的新格式（选中导出）：{type: 'smalltalk-sticker-library', version: 1, categories: [{name, content: [{name, url}]}]}，本机图的 url 是 data URL；整库「导出」仍是 smalltalk-stickers（图在文件里）。
//
// ■ H. 主动消息 / 朋友圈自动轮次的设置（覆盖上面「主动消息」「朋友圈」两节里写 2 次、写每天几轮的句子）
//   PhoneRecord.auto  {off?: true, proactive?: false, calendar?: false, daily?: 0–10, dailyMin?: 0…daily, moments?: 0, react?: false, keep?: 20–2000}（phone-auto.js normalizeAutoSettings；proactive / calendar 是 2026-12-08 的两个勾选，见「主动消息、约定」的数据一节）：
//     daily = 每天【最多】问几次，默认 5（AUTO_DAILY_DEFAULT）；dailyMin = 每天【至少】要真的发几次，默认 2，永远夹在 0…daily 之间（夹完等于默认就不写）。
//     今天「发了」的次数（autoUsage.sent）还不到 dailyMin 时，主动消息那次请求的说明用【强制版】（不给 [不发] 这个选项；只改最后一条 system，前缀不变）。
//     moments：只认 0 = 关；别的（含以前存的 1–10）一律当开，默认开不写。开着 = 【每个好友每天最多一轮】「刷朋友圈」，没有每天总轮数；两轮之间至少 30 分钟（MOMENTS_ROUND_GAP_MS）、一次检查最多一轮；2026-12-08 起归自动消息的总开关（auto.off）管。
//   PhoneRecord.autoUsage  {day, used, sent?, who?}：sent（> 0 才写）= 今天角色「真的发了」几次——只有两类算：主动消息真写入了气泡、刷朋友圈那一轮真的发了帖（一次请求算 1）；只点赞 / 评论、回应用户的帖子 / 评论不算。
//     跨天和 used 一起清零；只用来决定强制版，不参与「还能问几次」。【当前状态】，不进备份、恢复时不动。
//   头像描述请求（describeMyAvatar）按【自动请求】的规矩：先落盘（记下问过哪张）再发、第一条 system 和历史与平时逐字节一致、不执行隐藏标记、有 3 分钟总超时（AUTO_TIMEOUT_MS，到点 abort 当失败、忙碌标记一定清）、
//     发的时候占住手机的忙碌标记（phoneGen.busy）；手机忙 / 发送队列不空时它排在后面等（不插队）。界面上不出现任何提示。
//
// ■ I. 群聊补充
//   - 群成员可以不是好友（2026-12-03）：候选 = 所有卡还在的卡，好友在前、未加好友的带小标记（phone-group.js groupCandidateList）。「是不是好友」【不另存】，永远按「有没有它的私聊会话」现算（phone-store.js groupCandidates）；
//     群对象上没有好友标记。它只存在于群里：不进 Chats 好友列表、不生成私聊、不参与朋友圈和私聊的自动请求。删好友仍会把它从所有群里移出（原有行为）。
//   - 群通知条：成员变动留一条居中的灰条，存成 role 'system' 的消息 + notice（见 E）。显示文字和提示里那一行都由「种类 + 成员现在的名字」现拼；content 只是写入时拼好的文字，给不认识 notice 的旧版本页面兜底。
//     一次加几个人合成一条。建群 / 手动加人 / 移人各写一条；加人、移人之后发【一次】接话请求（不算每日次数、不执行隐藏标记、失败不重试）。删好友把它移出群时不写通知。
//   - 演绎触发的出入群：群聊固定规则 MEMBER_RULE（rules.member）认 [踢出:名字]、[退群]、[拉进群:名字]、[申请进群:名字]；只在用户亲手发消息的那次回复里执行（自动请求、接话请求、重新生成都不执行），不另发请求；
//     拉回 / 申请只认以前在过这个群的角色；一批最多 3 个，至少留 1 个成员；「申请」只是一条通知条，没有同意 / 拒绝。
//   - 群成员只知道自己在群期间的群消息：group.spans = {卡 id: [[加入, 离开|null]]}（见前面「群消息进成员的私聊」）。
//
// ■ J. 朋友圈补充
//   评论 MomentPost.comments[].to?: 'me' | 卡 id —— 被回复者（回复时和 re 一起写；不是回复不写；'me' 或非空字符串才留，坏的只丢这个字段；恢复时卡 id 换算）。读的地方一律走 phone-moments.js replyToOf(c, byId)：有 to 用 to，旧评论照旧按 re 现查。
//   待发清单 pending 的 kind 多一种 'mention'：{kind: 'mention', cardId, postId, commentId}（commentId 必须有）。
//   @名字：评论 / 回复内容里的 @名字（半角 / 全角 @；认好友的卡名和备注名，最长的优先，同名两张卡 = 拿不准、不认）；被点到的好友（现在的好友、不是写这条的人、看得见这条帖子、在这条帖子下还没说满 2 句）得一次请求。
//     一条评论最多叫 2 个（MENTION_MAX）；角色在 round / react / reply 请求里写的评论，整次请求合计最多叫来 2 个（mentionJobs）。【mention 那次请求产生的动作不再往下触发】（moments-store.js applyActions 只在 kind !== 'mention' 时算 mentionJobs），
//     所以最多触发别人一次；聊天里的 [朋友圈评论:…] 也不触发。受「让好友回应」开关管；不占主动消息次数、不算 sent；先划掉落盘再发、被占放回队首、刷新后不续发、3 分钟超时、失败不重试、不执行聊天类隐藏标记。
//   一条用户帖子最坏的请求数：可见好友 V 个（≤ 30）各一次 react、每个最多再叫 2 个 mention = 3V；用户每条评论最坏 5 次。（上面「所有会发请求的路径」里写「每个好友最多 1 次」的，指 react 那一种。）
//   回应的显示（覆盖上面「回应一次出现」）：用户发帖 / 评论后的回应【到一个显示一个】，不再压到全部结束后一次出现；排队不设时限（忙就等）；划掉之后才发现手机被占就放回队首（moments-store.js requeuePending）；刷新后不续发。
//   聊天里让角色去点赞 / 评论：隐藏标记 [朋友圈点赞:编号] / [朋友圈评论:编号:内容]（不写编号 = 用户最新一条这个角色看得见的帖子）；帖子编号 = phone-moments.js postCode（帖子 id 的 FNV-1a 哈希取模 36⁴，4 位 base36，只由 id 决定）；
//     朋友圈事件行都带「（编号 xxxx）」；只在用户亲手发的回复和重新生成里执行（applyChatMoments），不另发请求、不连锁；规则 MOMENT_CHAT_RULE / GROUP_MOMENT_CHAT_RULE（rules.moment）。
//
// ■ K. 手机发送排队（纯逻辑 phone-queue.js，实例 phone-gen.js replyQueue，发队列的是 chat-room.js pumpQueue；2026-12-03）
//   - 整个手机同一时间仍然只有一个请求（phoneGen.busy）。别处在请求、或【本会话自己正在回复】时，用户点发送：不拦、不弹、没有「停止」按钮，气泡立刻写进会话，这个会话的回复请求排进队列，空下来自动发。
//   - 每个会话最多一项（期间连发合成一次，轮到时按那一刻会话的全部内容拼提示）；先进先出；【只在内存里】——刷新、恢复备份、被顶走写入权（smalltalk:writer-lost）都清空、不补发；会话没了 / 只读 / 模型没配好时轮到了也悄悄丢掉。
//   - 优先于所有自动请求：phone-auto.js 的 gate / baseGate、朋友圈回应的等待、成员变动后的接话、头像描述都把「队列不空」当成忙。排着的那次就是一次平时的回复（执行隐藏标记、带听歌、抓网址、带新图；不算每日次数）。
//   - ↻ 和失败提示里的「重试」只要【本会话自己没在回复】就能点；别处忙时点了进队列，项带 {regenerate: true, batch: 点下去那一刻最后一批的消息 id}，轮到时核对最后一批，对不上就丢；排着时用户又发了新消息 → 降级成普通回复。
//   - 界面上排队时没有任何提示（用户定的）。用户亲手发的请求没有总超时。
//
// ■ L. 气泡时间错开和时间观念（纯逻辑 phone-pace.js；2026-12-03）
//   - 平时的回复（私聊、群聊、重新生成、成员变动后的接话）一批气泡按「读 + 打字」的节奏往后错开：第一条 = 收到 + 3–20 秒；之后每条 = 上一条 + 打字时间（2 秒 + 每字 0.3 秒，±25%，单条 ≤ 40 秒；表情 / 图片 / 搜图 / 通知条 2–3.5 秒）；
//     群里换人再加 1–4 秒；一批总跨度（从收到那一刻算）≤ 3 分钟，超了按比例压缩。界面流式时照收到的样子显示，落盘写错开后的时间。
//   - 时间单调：所有写入口（phone-store.js sendUserText / sendUserSticker / appendReply / 群通知）新气泡的时间 = max(现在, 会话最后一条 + 1 秒)（phone-pace.js paceFloor）。
//     会话最后一条已经比真实时间超前 ≥ 5 分钟：新一批不错开、各贴着最后一条 +1 秒；超前 > 15 分钟当时钟异常、不跟。所以【气泡的 at 可能比真实时间超前几分钟】。只影响新写入的气泡，旧数据不动，不新增字段。
//   - 读 at 的地方：主动消息「距最后一条 ≥ 4 小时」只会更晚轮到；每日次数按真实时钟；日历的「已处理到」按会话 updatedAt（真实写入时刻）封顶（phone-calendar.js realCap），超前的那几分钟里到点的事不会被悄悄算成已提过。
//   - 时间观念：预设 timeHint 开着时，历史里隔 ≥ 1 小时插一行分隔「—— 过了多久 · 日期时间 ——」（只由气泡时间决定，不破缓存）；最后一条 system 带「现在是…」和「这次对方隔了多久才回」。关着时见末尾「补记：跟随现实时间」。
//   - 回复气泡「逐条冒出来」是纯显示（chat-room.js pace*，localStorage smalltalk.noBubblePace=1 关掉），不改存储、请求和时间戳。
//
// ■ M. 备份顶层的 selection（src/backup-selection.js；2026-12-03）
//   BackupFile 顶层可选字段 selection: {chat?: {baseUrl, model}, memory?: {baseUrl, model}, phone?: {baseUrl, model}} —— 正在用的「接口 + 模型」。chat = RP 聊天用的（global.chatModel）、memory = 外置记忆压缩用的、
//   phone = 手机 Chat 用的（'phone' 记录的 modelRef；没有 modelRef = 跟着 RP 走，这时不写）。【不含接口 id、绝不含 key】（形状里没有放 key 的位置）；baseUrl 是规范化后的接口地址。
//   写：只在网页版、而且这次备份带了接口列表时写；某一处没选 / 指向命令行类内置接口 / 指向已不存在的接口 / 地址不在这次导出的接口列表里 → 那一处不写；三处都不写 = 不写这个字段。
//   读（恢复，planSelectionFill）：接口合并完之后另开一个事务，只给本机【还没选】（或选的接口已不存在）的那几处按地址补；本机已选好的一律不动；手机一处：备份里手机确实有记录、且本机没有 modelRef 才补
//   （手机没有 modelRef = 跟着 RP，RP 也没选才有意义——否则本地版会把手机从订阅悄悄改到付费接口）。旧备份没有这个字段，旧版本页面读到会忽略；坏数据在 cleanBackupSelection 里丢掉，不让恢复失败。
//
// ■ N. Ideas ——【已删除（2026-12-22）】
//   用户定的：Juttu 不再有「用户之间能看到彼此内容」的功能，Ideas（公开的想法墙）连代码、样式、图标、测试整个删掉；Feedback 保留（Supabase 地址和 anon key 挪到 src/supabase-config.js）。
//   下面是删之前的契约，留着给「读旧数据 / 旧备份」时查：当时本机存了三样——global.ideasMine（私人条目）、存储键 ideasCache（公开条目缓存）、
//   localStorage smalltalk.ideasLiked / smalltalk.ideasAuthor。现在的处理：
//     · global.ideasMine：留在 OPTIONAL_GLOBAL_KEYS，并加进 backup.js SELECTION_KEYS（和 notesHideDone 退役时同一个做法）——本机存着的原样留着（读档当作不认识的字段带着、没人读写），
//       新备份 / 镜像不带，恢复旧备份时安静地忽略（已有数据保持本机的，空浏览器不写，摘要里不提），旧镜像里的「其它/Ideas 私人条目.json」拼回时丢掉；
//     · ideasCache：留在存储里不清、没人读写；不进备份 / 镜像；提醒备份的数据指纹仍排除它；
//     · 两个 localStorage 键：留着没人读，也不再登记；「清空所有数据」整库清空时前两样跟着没（localStorage 偏好本来就不清）。
//   桌面布局 smalltalk.deskLayout 里存着的 'ideas' 那一格：phone-desk.js normalizeLayout 只认清单里的应用，读入时丢掉，别的图标位置不变（那一格空着）；没拖过的人默认 7 个连续排。
//   （以下为删除前的原文）桌面第 7 个应用；src/ideas-config.js、ideas-api.js、ideas.js 纯逻辑、ideas-mine.js、src/ui/phone/ideas/
//   - 数据在 Supabase 的公开表 ideas_items(id, content 1–20000 字, author, tags text[], likes, created_at, updated_at)（和用户另一个站 Moon 同一个项目），页面用 fetch 直连 PostgREST，不引入任何库。地址和公开的 anon key 写在 ideas-config.js
//     （那种 key 本来就是公开的，【不是模型 key】）。匿名可以读 / 新建 / 删除，update 只能改 content / author / tags，点赞只能走函数 ideas_like(item_id, delta)。请求都带 credentials 'omit'、referrerPolicy 'no-referrer'，
//     体里只有用户在 Ideas 里亲手填的内容，SmallTalk 的 key、聊天、人设一概不碰。请求统一超时：写 15 秒、读每页 20 秒（makeIdeasApi(fetch, timeouts)）；所有函数返回 {ok, …}、不抛、不自动重试。作者留空存成 'unknown'。
//   - 【公开内容一律只当纯文字渲染】：表里的内容、作者、标签谁都能写，主页面里存着模型 key，所以卡片 / 预览 / 编辑框里全是文本节点 / textContent / textarea.value，没有 innerHTML、没有 Markdown、没有链接；
//     不自动发给模型、不自动填进任何输入框，用户点了才复制到剪贴板。
//   - 本机存的两样（localStorage，界面偏好、不进备份，登记在 data-inventory.js LOCAL_STORAGE_PREFS）：smalltalk.ideasLiked（点过赞的 id）、smalltalk.ideasAuthor（上次填的作者名）。
//   - 私人条目 global.ideasMine?: {id: 'p-…', content, author, tags, createdAt, updatedAt, unsent?: true}[]：【内容】类（进整体备份，恢复取并集，只比 content.trim()，本机的原样在前、id 撞了换新；「清空所有数据」时一起清）。
//     只存本机、【从不上传】、永远不出现在对 Supabase 的请求里；一条都没有时不写（migrate.js OPTIONAL_GLOBAL_KEYS）；读入容错（ideas.js normalizeMineList）：不是数组 = 空，坏项丢掉，id 缺 / 不带前缀 / 重复就换新。
//     写入口和便签同一套：改 state.ideasMine（setIdeasMineField）再 save()；只读标签页 / 停止保存后 / 正在恢复时拒绝（ideas-mine.js mineBlocked）。
//     unsent?: true（默认不写，只认 true）：新建公开失败 / 超时时自动存成的私人条目、和「私人 → 公开」传到一半的那条的存盘标记。之后任一次列表加载成功，若表里已有 content.trim() 相同的公开条目，说明其实传上去了，本机这条悄悄删掉（ideas.js settleUnsent）；
//     用户编辑了内容就去掉标记。
//   - 乐观更新：弹框点保存 / 删除就关，卡片带「上传中 / 保存中」，失败时用户写的字不丢、也不产生重复（新建公开失败 → 转成私人 + unsent；编辑失败 → 重开编辑框带着改过的字；删除失败 → 卡片放回）。进行中的状态只在内存里。
//   - 公开条目的本机缓存 + 增量同步（2026-12-08，src/ideas-sync.js 纯逻辑、src/ui/phone/ideas/ideas-cache.js 读写）：存储键 ideasCache（【不在 global 里】，单独一个键，所以不会被整体备份 / 任何导出带走，
//     也不让「提醒备份」的数据指纹变化）：{version: 1, fullAt: 毫秒（上一次全量同步的本机时间，只用来判断是不是太久没全量了）, items: [{id, content, author, tags, likes, createdAt, updatedAt}]}（公开条目的副本，可以重新拉）。
//     读入容错：不是对象 / 版本不对 / items 不是数组 = 没有缓存；坏条目丢掉。上限：最多 5000 条、内容总字数 ≤ 6,000,000，超了丢最旧的（id 小的）。写入遵守手机写闸门（只读标签页 / 正在恢复时不写，照样能看、能拉）；写失败吞掉。「清空所有数据」整库清空时一起没。
//     进入应用：先画缓存、再后台增量同步；没有缓存 / 超过 1 天没全量过 = 全量；下拉刷新 = 再做一次增量同步（同步中再触发合并成同一次）。点赞数不显示（卡片 ☆ / ★ 只表示这台设备赞没赞过），likes 随同步清单顺带更新。
//     增量：有 updated_at 时 GET ?select=*&updated_at=gte.<缓存里最大的 updated_at>（服务器给的，不用本机时钟）+ GET ?select=id,likes（清单，对比出被删的 / 漏掉的）；没有时 GET ?select=id,likes,author,tags 对比，只取新的和 author / tags 变了的全文（id=in.(…) 每批 150 个）。
//
// ■ O. Clippings 的「原貌」（src/ui/clip-look.js；2026-12-05）
//   【只读、静态、不存储】：摘抄下面现画一个限高窗口，把划线所在那一整楼按聊天区同一套管线（pipeline.js displayMapFor / allScripts、render.js formatMessage）重画，划线处标亮并滚到位。所有卡都出（不再要求有启用的显示正则；没有手动开关）；
//   Clippings 的卡这一层是手风琴（同一时间只展开一张，所以只为一张卡准备正则）；懒加载（进入可见范围才读存档、画）。窗口里的结构和 class 与聊天区相同（.mes > .mes_block > .mes_text，不在 #chat 里、不带 mesid）。
//   安全（楼层内容来自第三方卡和模型输出）：走和聊天区同一个 DOMPurify 净化；前端卡不升级成 iframe、换成一行静态占位；窗口内容 inert、不执行脚本 / 事件处理器；<style> 的选择器前缀不同——
//   聊天区 .mes_text:where(:not(.clip-look *)) 、原貌 .mes_text:where(.clip-look *) ——所以卡的样式只作用在原貌窗口里，当前卡在聊天区的样式也不漏进别的卡的原貌。窗口底色先取本楼渲染结果里「卡的层」、再退回聊天区的
//   （topbar-tint.js floorLayerColor / chatSurfaceColor）。
//
// ■ P. 从手机进 RP 之后的后退规则（覆盖上面「后退键（层栈）」里 'rp' 层只提 Meetup 的说法；phone.js closePhoneToHome / rpFrom / rpHold）
//   从 Meetup 点存档（含「新对话」、导入聊天记录切到新存档）或从 Clippings 点摘抄进聊天，手机收起：点手机图标 = 回桌面（没解锁是锁屏），按后退 = 回上一级（Meetup 的卡 / 存档列表，或 Clippings，展开状态在内存里保留）。
//   rpFrom: 'meetup' | 'clippings' 记来源；层栈是 [app:<来源>（占位，rpHold 为真时手机收着也给出这一层）, rp]，所以回来源应用时层数刚好对上、【不在 popstate 里 pushState】（Chrome 会把没有用户操作就又压的条目标成可跳过）。
//   点手机图标作废时 rp 和占位层一起退掉。【新加任何「后退时重新打开别的东西」的路径都要保证不 pushState】；多级的下一级要每深入一屏算一层、id 稳定（Music 的 music:list / music:player / music:detail 就是这样）。
//   手机开着本身不算层：锁屏 / 桌面是根，停在那里后退 = 离开页面。
//
// ■ Q. 条目式聊天预设（2026-12-08；细节和理由见 docs/NOTES.md「手机：条目式聊天预设」；和上面 ChatPreset / 补记 B、C 冲突的以这里为准）
//   ChatPreset.blocks：有序数组，取代 system / traits / format 三格（数值项 maxBubbles / history / contextTokens / timeHint / params 不变）。
//     文字条目 {id, name, content, enabled}：都当 system 文字；enabled false 或 content 空（trim 后）= 不出字。
//     占位 {id, marker}：marker ∈ 'profile' | 'rules' | 'history'，各恰好一个；id 固定 'm-profile' / 'm-rules' / 'm-history'（phone-data.js MARKER_IDS）；不能删、没有内容，可以移动。
//       profile =「角色与资料」：世界书（位置 0–3）；预设里没有 id 'sys' 的文字条目时，前面再放一段出厂角色介绍（私聊 DEFAULT_SYSTEM 过宏 / 群聊 群开头）。
//       rules  =「程序规则」：（群聊且没有 'format' 条目时先放群格式）搜图规则 → 固定规则（fixedRules 顺序）→ 表情提示。
//       history =「聊天记录」：之前的拼成第一条 system；之后的拼成一段放进最后一条 system 的最前面（平时 / 自动请求相同；有它时最后一条 system 一定发）。
//     固定 id 的文字条目：'sys'（开头设定）、'traits'（性子和习惯）、'format'（怎么回）。群聊：'sys' 位置 = 群开头、'format' 位置 = 群格式（内容和开关不起作用）；'traits' 原样不过宏；其它条目过宏。
//     宏：所有条目都认 {{maxBubbles}}（群里 = groupMaxBubbles）+ 酒馆宏；段与段 '\n\n'，空段跳过。
//     上限 BLOCKS_MAX 300（含占位）、BLOCK_TEXT_MAX 100000 字、BLOCK_NAME_MAX 80 字。
//   迁移（normalizeChatPreset，幂等）：没有能用的 blocks → 旧三格（老规则：缺 = 出厂、LEGACY_* 原文 = 新出厂、traits 空串尊重）→ [sys, traits, profile, format, rules, history]，旧字段删掉。
//     固定 id 条目内容恰好等于以前出过厂的原文（LEGACY_BLOCK_TEXT）→ 换成现在的出厂文字。blocks 能用时一律以 blocks 为准，旧字段忽略并删掉（2026-12-08 复核：还没更新的旧版本页面写回一次 'phone' 记录会给预设补上出厂的旧三格、blocks 原样留着，旧字段要是能覆盖条目，用户改的内容就被静默换回出厂文字）；改条目文字用 setBlockText。
//     容错：坏 blocks → 迁移 / 出厂；占位缺的补（history 末尾、rules 在其前、profile 在 rules 前）、重复只留第一个；条目 id 缺 / 重复 / 撞占位 id → 'b1'、'b2'…
//   逐字节约束：迁移后的默认预设（以及迁移后的任何旧预设）拼出的 messages 和改造前完全相同（test/phone-blocks.test.mjs + test/fixtures/phone-blocks-baseline.json）。
//   文件：PRESET_BODY_KEYS = blocks, maxBubbles, history, contextTokens, timeHint, params；导出 {type: 'smalltalk-phone-preset', version: 2, name, preset}；version 1（旧三格）仍能导入。
//     另认 {__nuojijiChatPreset: true, blocks: [...]}（phone-preset-import.js parseNuojijiPreset）：custom → 文字条目（名字 / 内容 / 开关原样）；marker context → history；
//     第一个启用的资料类 marker → [profile, 出厂 format 条目, rules]；thinking 等其它 marker 丢；params 映射（maxTokens 只在 ≤ 4000 时用）；regexRules / mode 忽略。
//   备份判重 chatPresetSig：数值项 + 条目（顺序、name、content、enabled、占位种类；只有三个固定 id 计入，别的条目 id 不比）。

// ═════════════════════════════ Feedback（意见箱，2026-12-09，src/feedback.js、src/ui/phone/feedback/） ═════════════════════════════
// 桌面上的应用（Ideas 2026-12-22 删掉后是第 7 个）。访客（任何打开网页的人）和站长之间一对一的匿名对话 + 站长发给所有人的公告 / 投票。不发任何模型请求，和手机的自动请求 / 忙碌 / 写入锁无关。
// 服务端：一个 Supabase 项目（src/supabase-config.js 的地址和公开 anon key；以前和已删除的 Ideas 共用，那时在 src/ideas-config.js），表对匿名全关（RLS 无策略 + revoke），
//   只能调 security definer 函数（POST /rest/v1/rpc/<名字>，体是下面的参数）；建表 / 函数的 SQL 在 docs/feedback/setup.sql（不进仓库，用户自己跑）。
// 身份：访客 = 暗号 p_token（localStorage smalltalk.feedbackToken，32 位十六进制；服务端只存 sha256(暗号) 的十六进制当会话 id「thread」）；
//   管理员 = 口令 p_pass（localStorage smalltalk.feedbackAdmin；服务端存 sha256，10 分钟错 10 次锁 10 分钟）。两样只出现在请求体里。
// 本机：只有三个 localStorage 键（另一个是 smalltalk.feedbackSeen，红点用），都是「当前选择」，不进备份；没有 IndexedDB 字段。
//
// 函数返回的都是一个 JSON 对象：成功 {"ok": true, ...}，失败 {"ok": false, "error": 代号}（代号：bad_token / empty / too_long / rate_limited / denied / not_found / bad_vote / bad_thread）。
//   时间是 timestamptz 的 JSON 串（ISO 8601），id 是正整数。
//   访客：
//     feedback_fetch(p_token)                       → {ok, messages: [Msg]（这个暗号的，最近 500 条，旧→新）, posts: [Post 带 my_vote]（最近 100 条）}
//     feedback_send(p_token, p_content)             → {ok, message: Msg}        （1–2000 字，首尾空白去掉；每暗号每小时 30 条、全站每小时 600 条）
//     feedback_vote(p_token, p_post_id, p_vote)     → {ok, my_vote}             （p_vote 1 支持 / -1 反对 / 0 取消；只能投 has_vote 的公告）
//   管理员（口令不对一律 {ok:false, error:'denied'}）：
//     feedback_admin_check(p_pass)                  → {ok}
//     feedback_admin_threads(p_pass)                → {ok, threads: [{thread, last_at, last_from_admin, last_content（前 80 字）, count}]}（最近活动的 500 个，新→旧）
//     feedback_admin_thread(p_pass, p_thread)       → {ok, messages: [Msg]}（最近 1000 条）
//     feedback_admin_reply(p_pass, p_thread, p_content) → {ok, message: Msg}    （只能回已经有消息的会话）
//     feedback_admin_posts(p_pass)                  → {ok, posts: [Post 带 up / down 票数]}
//     feedback_admin_post(p_pass, p_content, p_has_vote) → {ok, post}
//     feedback_admin_delete_post(p_pass, p_post_id) / feedback_admin_delete_message(p_pass, p_message_id) → {ok}
//   Msg  = {id, from_admin: boolean, content, created_at}
//   Post = {id, content, has_vote: boolean, created_at, my_vote?: 1|-1|0（只在访客那份里，只是自己的）, up?, down?（只在管理员那份里）}
//   访客永远拿不到别人的消息、票数、别人的投票；thread（暗号的哈希）只给管理员，界面上显示成 shortCode(thread) 的 4 位代号。
//
// 页面里（src/feedback.js makeFeedbackApi(fetch, timeouts)：写 15 秒 / 读 20 秒超时，所有方法返回 {ok, ...} 或 {ok:false, error, code?}，不抛）规范化成：
//   FeedbackMessage = {id, fromAdmin, content, at（毫秒）}；FeedbackPost = {id, content, hasVote, at, myVote: 1|-1|0, up?, down?}；
//   FeedbackThread = {thread, lastAt, lastFromAdmin, lastContent, count}。坏行丢掉；返回不是对象 / 没有 ok:true = 失败，页面照常显示。
//   服务端来的文字一律只当纯文字渲染（textContent），不过 Markdown / HTML。
//
// 【补记：附件（2026-12-16）】一条消息可以带一个附件（访客把自己的正则 / 脚本发给站长；站长回复也能带一个发回去）。
//   FeedbackAttach（发送时 / 下载回来的）= {name: string, text: string}：name 1–100 字（发前 cleanAttachName：去控制字符、去首尾空白），
//     text 1–200000 字（按码点数；原样发、原样存，只当一段文字；不能含 \u0000）。上限常量 src/feedback.js ATTACH_NAME_MAX / ATTACH_TEXT_MAX，和 SQL 检查一致。
//   服务端（docs/feedback/setup.sql；老库跑 docs/feedback/migrate-20261216-attach.sql）：feedback_messages 多 attach_name / attach_text / attach_len 三列（都可空）。
//     feedback_send(p_token, p_content, p_attach_name?, p_attach_text?)、feedback_admin_reply(p_pass, p_thread, p_content, p_attach_name?, p_attach_text?)：
//       两个附件参数都给才算带附件；content 仍必须 1–2000 字（页面在只有附件时自动填「[附件] 名字」，attachOnlyContent）；
//       新错误代号 attach_too_big / bad_attach；访客每会话每小时最多 10 个带附件的（rate_limited）。
//       【不带附件时请求体和以前逐字段一样】（老库函数不认新参数）；带附件而服务端是老库（PostgREST 404 / 300）→ 页面代号 no_attach「对面还不支持附件」。
//     列表（feedback_fetch / feedback_admin_thread）和发送回包里的 Msg 多三个字段 has_attach: boolean, attach_name: string|null, attach_len: int，【永远没有正文】。
//     feedback_attach(p_token, p_message_id)（只能取自己会话里的）/ feedback_admin_attach(p_pass, p_message_id) → {ok, attach: {id, name, text}}；取不到一律 not_found。
//   页面里：FeedbackMessage 多一个可选的 attach = {name, size（字数）}，只在 has_attach === true 时有（老库返回 = 没有这个键，形状不变）。
//     api.send(token, content, attach?) / api.adminReply(pass, thread, content, attach?) / api.attach(token, id) / api.adminAttach(pass, id)。
//   已选未发的附件只在内存（feedback-app.js S.attach），不存本机、不进备份；下载 = 点了才取正文、直接存成文件（safeAttachFileName：只留安全字符，只会是 .json / .txt），
//     正文绝不放进页面、只在用户点了气泡上的「导入」时才经各类现成的导入入口导入（绝不自动）。附件里像有密钥（looksLikeSecret）时发前问一句，默认取消。【补记 2026-12-17】入口「附件」（访客 / 管理员一样）先问来源：「从文件中上传」（系统选文件）/「从 Juttu 中选择」（attach-pick.js：勾「正则」「脚本」＋ 行：「全局正则」、带正则的预设「预设：名」、角色卡（顺序 = Meetup 的 listCards），「添加附件」要类别和行都勾了才亮）。一项 = 那一项自己的标准导出（正则 = 整组导出的 JSON 数组，脚本 = scriptFileObject 的 JSON 数组）；多项 = 合集 {format:'smalltalk-attach-bundle', version:1, items:[{card, kind:'regex'|'scripts', name, text}]}，名 Juttu附件合集-N项.json，总长超 ATTACH_TEXT_MAX 不添加（feedback.js makeAttachBundle / parseAttachBundle / bundleFiles，项数 ≤ BUNDLE_ITEMS_MAX 200，形状不对当普通文件）。下载合集 = 拆成各项文件打成 .zip。预设只取 extensions.regex_scripts 那一组，预设本体和连接信息不进附件。气泡上「下载」旁有「导入」（attach-import.js）：单个附件弹「导入到：正则（全局）/ 脚本（选一张卡）/ 世界书 / 主题」（猜中的排第一标「（看着像）」，调 importer.js importFiles / theme-pack-ui.js importThemeFile；脚本再弹选卡列表：当前卡 = tab-scripts.js importScriptFiles，别的卡 = archive.js appendCardScripts(cardId, items)，走和 replaceCardContent 给非当前卡写记录同一条路（op + store.set + invalidateArchiveTab），不切卡；导入的脚本先关着，放行指纹只算启用的脚本所以不受影响）；合集不问去处：regex → 全局组，scripts → 共用一次选卡。
// ═════════════════════════════ 保险箱（vault；2026-12-11 第 ② 阶段：给 key 设密码；src/vault/、src/llm-vault.js、src/vault-state.js、src/vault-migrate.js、src/ui/vault-*.js） ═════════════════════════════
// 【第 ② 阶段现行契约，和下面第 ① 阶段的记录冲突时以这里为准】设计 docs/vault-plan.md（末尾「第 ② 阶段实现记录」）。
//
// 两种模式（只在网页版 direct；本地版永远不走保险箱）：
//   明文模式（默认，没设密码）：和以前一模一样——key 明文存在 'endpoints' / 'imgsearch'，页面直连，不建保险箱 iframe。第 ① 阶段的试验开关 smalltalk.vault 已删除。
//   保险箱模式（存储里有 'vault' 键）：key 只以密文落盘；主页面存储里没有任何明文 key（唯一例外：迁移做到一半的「明文 + 密文并存」过渡态，
//     下次锁屏解锁时补完；这期间保险箱模式下一切改接口的操作都被拒——llm-vault.js mustEdit / commit、MIGRATION_PENDING）；带 key 的请求由保险箱 iframe 代发（llm.js direct() → llm-vault.js）。
//   解锁过渡页：保险箱 → 主页面另有一种没有 id 的消息 {type: 'vault-ui-busy', busy: true | false | 'done'}（开始 / 没成 / 成了算密钥推导），主页面据此在算的时候禁用密码页上的「跳过」「忘了密码？」、数连着没成几次（ui/vault-boot.js）；转圈画在保险箱自己的密码框里。原来主页面那行「解锁中…」（data-fk="vault-busy"）2026-12-12 删了。手写体「Hyvä juttu.」欢迎页（2026-12-12 起）不在解锁之后，而是画在页面一打开的启动遮盖上（index.html 内联脚本打 data-boot-splash，style.css body::after；2026-12-12 起兼当加载页：字的书写速度跟着加载走——先写到约 75%，应用没准备好就越写越慢不写完，phone.js liftBootCover 在应用准备好时调 index.html 的钩子 window.__juttuSplash.finish(done)，它读出当前位置写进 <html> 的 --splash-from / --splash-ty / --splash-dur 并打 data-boot-finish，CSS 接着写完后调 done，再停 0.2 秒淡出撤遮盖，兜底定时 1.2 秒；慢提示分两种：真失败全屏 #boot-fail，只是慢 20 秒后一小块 #boot-slow；新属性 / 变量登记在 page-guard.js OWN_ATTRS / OWN_PROPS）。
//
// 存储键：
//   'vault'      VaultBlob（src/vault/keyring.js）= {format: 'smalltalk-vault', version: 1, vaultId: 16 字节 b64, updatedAt: ISO,
//                wraps: [{kind: 'password', kdf: {name: 'PBKDF2', hash: 'SHA-256', iterations（写 3000000；读时只认 100000～10000000）, salt: 16 字节 b64}, iv: 12 字节 b64, data: AES-GCM(密码钥匙, DEK 32 字节)}, …以后的 kind: 'prf'（不认识的 kind 跳过）],
//                body: {iv, data: AES-GCM(DEK, JSON 正文)}}。正文 = {v: 1, endpoints: Endpoint[]（含 apiKey、models、modelCtx）, imgsearch: 图片搜索接口[]（含 apiKey）}。
//                AAD：包装 ['smalltalk-vault', 1, vaultId, kind, 'PBKDF2', 'SHA-256', iterations, salt]；正文 ['smalltalk-vault', 1, vaultId, 'body', updatedAt]。
//                进完整备份和镜像里那一个加密文件（2026-12-31，见文件末尾「补记：保险箱模式的备份（带密文 key）」）。
//   'endpoints'  保险箱模式下是公开缓存 {version: 2, endpoints: [{id, name, type, baseUrl, models, modelsFetchedAt, modelCtx?, hasKey}]}（没有 apiKey；llm-vault.js storeEndpoint）。
//   'imgsearch'  保险箱模式下是公开缓存 {version: 1, list: [publicProvider 的结果（没有 apiKey，有 hasKey）]}。
//   sessionStorage 'smalltalk.vaultTodo' = 'setup'|'change'|'disable'：接口页点了「给 key 设个密码 / 改密码 / 不再加密」就记下并重新加载，启动锁屏上读一次就删（ui/vault-boot.js）。
//   权威的那份是密文；公开缓存只给显示用。保险箱每改一次表，回一份新密文 + 公开信息，主页面在一个事务里写 'vault' + 'endpoints' + 'imgsearch'（llm-vault.js commit）；
//   写失败就让保险箱 reloadBlob(存储里那份) 回到存储的状态。
//
// 启动顺序（app.js；ui/vault-boot.js）：decideVaultBoot（initArchive 之前：读 'vault' 和待办；要走保险箱就关闸门 src/vault-state.js closeGate）
//   → initArchive、建界面 → runVaultBoot：手机钉在锁屏（phone.js holdVaultLock，测试开关也不管），html[data-vault-locked] 盖住整页（宽屏手机居中），
//   建保险箱、握手 → 锁屏看着和平时一样（时钟 + 指纹，html[data-vault-tap]）；点一下锁屏（phone.js holdVaultLock 的 onTap）→ 盖一层密码页
//   （.ph-vault-page：压暗模糊的锁屏，正中占位里保险箱画的密码框 + 框右端箭头，回车也提交；左下「跳过」、右下「忘了密码？」是主页面画的，
//   后者这次页面加载里连着没成 3 次——数 vault-ui-busy 的 busy:false——才出现；两者都走 hideUi，没有新消息类型；除此之外没有任何文字；
//   密码错 = 框抖一下、清空、不出字，别的错照常出字；算密钥时框禁用、箭头转圈）→ 解锁后顺带做锁屏上才能做的事（设密码迁移、改密码、不再加密、补完做到一半的迁移；
//   这些表单和设密码一样摆在时钟下面的占位上）
//   → seal（封存）→ 开闸门 → renderAll。闸门关着时：render.js createFrame / upgradePre 不建楼层前端卡（留占位，开门时补），script-host.js wanted 返回 'locked'（沙箱和直通模式都不建）。
//   这保证握手（只认第一次 hello）和收密码时页面上只有我们自己的代码。封存后保险箱拒绝 unlock / setup / importPlain / changePassword / disable。
//   跳过 = vaultInfo.unlocked 为假：要 key 的请求报 VAULT_LOCKED_TEXT（「还没解锁 key：刷新页面……」）；自动请求在落盘计数之前被挡（phone-gen.js modelProblem、memory.js memoryRefStatus 问 vaultLocked）。
//   只读标签页：照样能解锁、能发请求；不做设密码 / 改密码 / 关掉 / 补迁移，也不能在保险箱里增删改接口（canWrite）。
//   保险箱起不来 / 被拆 / 重新加载 / 版本对不上：锁屏上说明 +「刷新」「跳过」；之后的请求报错提示刷新。【没有退回直连】。
//
// 协议 v2（vault-protocol.js REQUEST_TYPES 的注释是逐条的权威说明）：状态 ready → open（unlock / setup）→ sealed-open；ready → sealed-locked（跳过）。
//   只有 setup / importPlain 能带明文 key（而且只在封存前、对应状态下执行）；别的消息任意深度出现 apiKey / password / key… 字段一律拒绝。
//   地址和 key 只从保险箱自己的表单进来：editEndpoint（名字 / 地址 / key / 粘贴连接信息）、editImgSearch（key 框 + 测试，只用新填的 key）。
//   editEndpoint 新增时（2026-12-12）表单默认「自动」：多行框也在保险箱 iframe 里，点「确定」由 vault-ui.js 解析后填进那几格、照常走同一次 submit
//   （值的形状 {name, baseUrl, apiKey, model} 不变，没有新消息类型，vault-ops.js 不知道有自动这回事）；没认出地址 / 保存被拒就切到手动。主页面的明文表单（provider-panel.js）同一套。
//   站点绑定：接口地址改了一个字（逐字比较，比原来的同源更严）而没在表单里同时填新 key → 表单报错不保存；图片搜索的模板 / key 放法改了同理。
//   updateEndpoint 只收 name / models / modelCtx（带 baseUrl 就拒绝）；addEndpoint 只收 name / baseUrl（不带 key，恢复备份用）。
//   出门检查：回给主页面的值里有 apiKey 这类字段 → 整条换成内部错误（只有 disable 例外）；长 key（≥ 8）出现在文字里 → 换成 [已隐藏]。
//   保险箱 → 主页面另有一种没有 id 的消息 {type: 'vault-ui-size', h}：界面要多高，主页面据此调占位高度（ui/vault-host.js placeVault：iframe 不挪，用 position: fixed 盖在占位上）。
//
// 迁移（src/vault-migrate.js，绝不丢 key）：任何时候存储里要么有完整明文，要么有核对过的密文，可以两样并存（P + V），绝不两样都没有。
//   设密码：setup（保险箱自检：同一密码从头解一遍逐项比对）→ 只写密文（P + V）→ 读回 + verifyBlob → 一个事务把明文换成公开缓存（V）；每步失败回到 P。
//   不再加密：disable → 先写回明文（P + V）→ 读回核对 → 删密文（P）。改密码：DEK 不变，原子替换 'vault' 一个键，读回后 reloadBlob 让保险箱认新包装。
//   启动时发现 P + V（上次做到一半）：按保险箱模式走，解锁后 finishMigration（importPlain 并进 → 写 → 核对 → 去掉明文）。
//
// 【已被文件末尾「补记：保险箱模式的备份（带密文 key）」取代，留着备查】保险箱模式下的备份 / 镜像 / 恢复（第 ② 阶段的过渡）：exportEndpointsForBackup 不带 apiKey（同本地版），完整备份 / 一键备份都不带 key，导出框里一句说明；
//   镜像的「加密的接口和 key」那一行不可用（一句说明，keysCapable 为假）；恢复时备份里的 key 去掉（只恢复名字 / 地址 / 模型名单，摘要里说一句），
//   镜像的加密 key 文件跳过（主页面不解开）；图片搜索接口经保险箱 imgImport 并入（不带 key）。没解锁时恢复接口会失败（摘要里有原因），别的照常。
//
// ───── 以下是第 ① 阶段（2026-12-11 上午）的记录：开关、过渡消息、退回直连都已作废，留着备查 ─────
// 设计全文 docs/vault-plan.md（J 节「第 ① 阶段」、末尾「第 ① 阶段实现记录」）。目标是以后让 key 藏在页面够不着的地方；这一阶段只把「带着 key 发请求」
// 搬进一个隔离的小页面（sandbox="allow-scripts" 的 srcdoc iframe，没有 allow-same-origin，下称保险箱）里做，【key 仍明文存在 endpoints / imgsearch 里，
// 由主页面每次请求前递进去】——没有安全收益，只为把代发这条路做出来、测稳。
//
// 开关（已删除）：localStorage 的 smalltalk.vault === '1'（llm.js VAULT_SWITCH_KEY；页面加载时读一次）。默认不存 = 关 = 和以前逐字节一样（llm.js direct() 直接返回 llm-direct.js 的实例）。
//   界面上没有入口；本地版（server 后端）永远不走保险箱；backendKind() 开着时仍报 'direct'（界面不用分）。
//   开着时由保险箱发的：生成（generate / complete，含记忆压缩、手机 Chat、各种自动请求、「测试连接」）、拉模型列表（fetchEndpointModels）、
//   用户自己加的图片搜索接口（ui/phone/web-image.js fetchProvider → llm.js vaultImgSearch；必应 / 维基那两步不带 key，照旧在页面里发）。
//   接口的列表 / 增删改 / 整体备份的出口照旧在页面里（不发网络请求）。
//
// 启动：app.js 在 initArchive 之前调 llm.js prepareVault()（不等它）；llm-vault.js 一创建就让 ui/vault-host.js startVault 建 iframe，
//   VAULT_READY_TIMEOUT_MS（8 秒，从取源码开始算的总时间）内没就绪 / 源码取不到 / 装载出错 / 握手的协议版本 v 对不上（vault-protocol.js handshakeCheck）→ iframe 拆掉，控制台和杂项页日志记一行「保险箱（试验中）用不了…」，这次页面加载改由页面直接发。
//   保险箱就绪后又被重新加载（有人挪了节点等）/ 被拆掉 → 在途请求失败，之后改由页面直接发（同样记一行）。
//   「请求被跨域拦下」不自动改发：可能已经到了上游、花了额度；报错文字末尾多一句 vault-ops.js VAULT_NETWORK_NOTE（Origin 是 null 的原因）。
//
// iframe：固定挂在 <body> 下、绝不挪动（实测：一挪就重新加载、内存全丢）；data-vault="srcdoc"、sandbox="allow-scripts"、referrerpolicy="no-referrer"、allow=""；
//   1×1、opacity 0、不接鼠标、不进 Tab 顺序（不用 display:none，有的浏览器会暂停它）。页面里没有任何可见内容。
//   源码：主页面 fetch(相对 vault-host.js 的地址) 取 src/vault/loader.js VAULT_MODULES 里那几个纯模块的源码（走 sw.js，离线也有），塞进 srcdoc 里一个
//   <script type="application/json">；iframe 里的装载器按叶子在前的顺序把相对 import 换成 blob: 地址、import() 入口 vault/vault-main.js。
//   srcdoc 自带 CSP：default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data:; connect-src https:（页面是 http 时再加 http:）; form-action / frame-src / base-uri 'none'。
//   「从哪加载」可换：loader 对象 {kind, prepare(ctx), apply(iframe, prepared)}（loader.js SRCDOC_LOADER）；将来的「备用域名」loader 只换这两个方法。
//
// 握手（window.postMessage，对 opaque origin 只能写 '*'）：
//   保险箱 → 父：{type: 'vault-loaded', v: 1}（模块加载好了）或 {type: 'vault-boot-error', message}；
//   父 → 保险箱：{type: 'vault-hello', v: 1, pageUrl} + transfer [MessagePort]。保险箱只认第一次 hello（之后不再听 window）；
//   保险箱 → 父（走端口）：{type: 'vault-ready', v: 1}。父页面只认 source === iframe.contentWindow 的消息；握手后再收到 vault-loaded = 保险箱被重新加载了。
//
// RPC（之后全走端口；校验 vault-protocol.js checkRequest，原则：任何代码都可能拿到端口，保险箱对任何来信只做安全的事）：
//   请求 {id: 正整数, type, args: 普通对象} → {id, ok: true, value} / {id, ok: false, error: {name: 'Error'|'AbortError', message, gatewayRetry?: true}}；
//   流式事件 {id, event: 'delta', text: 增量}（同一块网络数据里的多个事件合成一条，主页面累加成全文再调 onDelta(textSoFar)）、{id, event: 'usage', usage: NormalizedUsage}。
//   type 白名单：
//     status                 → {v, stage: 1, endpoints: 个数, imgProviders: 个数}
//     stage1-plain-keys-REMOVE-IN-STAGE2 （第 ① 阶段的过渡口，vault-protocol.js STAGE1_PLAIN_KEYS 已在第 ② 阶段删除，现在的白名单看 vault-protocol.js；下面是当时的形状）{endpoints?: Endpoint[]（整表替换）, imgProviders?: 图片搜索接口[]（每次搜图递一条，id 是这次调用专用的「原 id 或 draft」#序号，搜完保险箱就删）} → true
//     post                   {body: 同 llm-direct.js post 的第一个参数} → 流式，ok(全文)
//     abort                  {id: 要中止的请求 id} → true（主页面这边按停止时立刻以 AbortError 结束，不等保险箱回话）
//     fetchModels            {id: 接口 id} → {models, modelsFetchedAt, modelCtx|null}（写存储由主页面 llm-vault.js 在同一个事务里核对「地址和 key 没变」后做）
//     imgSearch              {providerId, q, timeoutMs?} → {thumb} | {reason, kind}（同 imgsearch-fetch.js fetchProvider，永远不抛）
//   拒绝：不是普通对象、id 不对、type 不在白名单、args 里任意深度出现 apiKey / api_key / password / passphrase / secret / key / dek / prf 字段（只有过渡消息例外）、
//     字符串总长超过 32 MB、嵌套超过 64 层、有 Date 之类不认识的对象。被拒的回 {ok: false, error: {message: '保险箱拒绝了这条消息：…'}}。
//   地址绑定：保险箱只用自己表里的 baseUrl（路径固定 /chat/completions、/models）和图片搜索接口的模板拼地址；消息里写什么地址都没人看。
//   出门前最后一道：只用这次请求那一把 key（接口的 / 图片搜索接口的），且 key ≥ 8 个字符（vault-ops.js MIN_SCRUB_KEY_LENGTH；`1`、`none` 这类短 key 不参与），
//     只查要发出去的字符串值（增量 text、value 里的字符串、error.message），不查信封；查到就把那一段换成 [已隐藏] 照发，不把整条换成错误。
//     报错文字照直连（llm-direct.js 的 scrub，不分长短）；模型正文只有原样出现这次请求的长 key 时才和直连不同（直连照显示）。
//   中止：signal 已经中止 → 不发请求（client.stream 直接拒绝，llm-vault.post 在等保险箱和递 key 之后各查一次）；等保险箱就绪时也和 signal 赛跑。
//   iframe 被拆掉（MutationObserver 盯 body 的子节点）→ 在途请求以普通错误结束（不重发），之后 alive() 为假 → 退回直连 + 日志。
//   保险箱里发出的请求：和页面直连同一份代码（llm-direct.js / imgsearch-fetch.js），请求体逐字节一样；区别只有请求头里的 Origin 是 null（sandbox 的 opaque origin）。
//
// 多标签页 / 只读 / 写入权被顶：每个页面各有自己的保险箱（各自的内存）。只读判断在主页面（fetchEndpointModels 前查 canWrite，保险箱那头永远放行，它改的只是内存里的表）。
// 不进备份、不写任何存储；保险箱里也用不了存储（opaque origin）。

// ───────────────────────────── 卡头像缩略图（2026-12；纯逻辑 src/card-thumb.js，读 / 补 src/ui/card-thumbs.js，写入挂钩 store.js） ─────────────────────────────
// 为什么：CardRecord.avatar 是整张原图（导入 PNG 卡时就是原文件，常 1–2 MB）。Meetup、导入选卡、写卡「对比」选卡、手机 Chat 的会话 / 好友 / 群成员 / 朋友圈 / 通知条
// 都只要「名字 + 32px 头像」，却要整条读所有卡记录再解码原图（30 张大头像 4 倍降速首开 19 秒）。所以另存两份【派生数据】，列表只读它们：
//   'cardlist:<cardId>'  卡目录项 {v: 2, id, name, createdAt, usedAt, sig, guide?}：sig = 头像指纹（avatarSig：长度 + 首尾各 64 字符 + 中间 256 个抽样点的 FNV-1a，【不扫全串】，没头像 = ''）；
//                        guide = 说明书卡的版本号（不是说明书卡就没有这个字段；启动找说明书卡只读它，不再把每张卡整条读一遍，ui/guide-card.js guideCards）。v 1 的旧目录项当没有，读卡记录重建。
//                        store.js 在写 / 删 'card:<id>' 的【同一个事务】里顺手写 / 删（derivedCardOps），所以永远和卡记录一致，不用在十几个写卡的入口各处理。
//   'thumb:<cardId>'     小头像 {v: 1, sig, url, failed?}：url = 128px 以内的正方形（居中裁，和列表里 object-fit: cover 一致）webp data URL（不支持 webp 编码时 png；
//                        原图字符串 ≤ 24000 字符时就是原图本身）。sig 和目录项的 sig 不同 = 过期（头像换了），列表退回用原图并重新生成；failed = 生成不出来（图坏了），
//                        记下来不再试、列表一直画占位。生成在空闲时一张一张做（scheduleThumbs）：解码 + 缩小在主线程之外（createImageBitmap + OffscreenCanvas，不支持才退回 Image + canvas），
//                        用户在滚动 / 点按时先等；写入走 store.transact 并在事务里重核头像指纹。
// 谁用：archive.js listCards() 返回 [{id, name, avatar, sig, createdAt, usedAt, chatCount, guide?}]，avatar 是小头像（还没有小头像 / 没头像 = ''：列表画名字首字的占位，**不塞原图**——30 张 1 MB 原图光设 src + 解码就近 1 秒）；
//   读过的目录项 / 小头像放在内存里（card-thumbs.js entryMem / thumbMem），再画不碰存储；卡记录一写（store.js setOnCardsWritten）对应内存项作废。补好一张小头像通知 onThumbReady(id, url)：
//   Meetup 只换那一个 <img>（不整页重画），手机的卡信息缓存更新。老数据补目录项时整条卡记录【最多读一遍】（读出来建目录项，原图暂存给补小头像用；当前卡直接用内存里的）；需要清晰原图的地方
//   （看大图、写卡页头像预览、导出卡、说明书卡比对）自己读卡记录。当前卡的头像在内存里（state.avatar）：displayAvatar(entry, state.avatar) 指纹一致就用小头像，
//   刚换还没落盘的才用内存里的原图（指纹是抽样的，不扫全串）。
// 谁让它作废：不需要谁。改头像的入口（导入卡 / 同名更新、写卡页换头像、恢复备份、酒馆 zip 导入、说明书卡换新、卡头像编辑）都只是写 card:<id>，
//   写的时候目录项里的 sig 跟着变，旧小头像自动对不上。手机里的头像（PhoneProfile.avatar / PhoneSession.chatAvatar，phoneimg:）本来就缩到 ≤ 512px，不在这里。
// 归类：派生数据（data-inventory.js STORE_KEYS.cardList / cardThumb）——不进整体备份、不进镜像（store.js 的派生写入不通知监听方，mirror 也不认这两种键）、
//   不进酒馆导出；恢复备份 = 写卡记录 = 目录项自动生成，小头像随后台补；删卡（批量里的 del 'card:<id>'）一起删两者；备份提醒的数据指纹不看它们；
//   存储占用算进「角色卡」。老用户第一次打开：目录项缺 → listCards 读一遍卡记录建目录项并补写，小头像在空闲时补，补之前列表画占位。
// 只读标签页：照常读；生成的小头像记在内存里，写入被闸门拒绝后不再试写。

// ───────────────────────────── MVU 变量（2026-12；纯逻辑 src/mvu.js + src/mvu-formats.js，接线 src/ui/mvu-sync.js；调查 docs/mvu-compat-notes.md） ─────────────────────────────
// MVU（MagVarUpdate，MIT）的对外约定：模型在回复里写 _.set / _.add / _.insert(_.assign) / _.delete(_.remove / _.unset) 命令或 <JSONPatch>，
// 按楼算出每楼每候选一份状态。我们不跑 MVU 的远程代码，在宿主里照它的行为算（第一批：只有解析 + 每楼状态，没有给脚本的 Mvu 对象 / 事件 / 宏 / 占位符）。
//
// 存在哪：【没有新字段】——就是现成的楼层变量 ChatMessage.variables[swipeId]（每个候选一份，同酒馆助手 / 真 MVU 的 chat[i].variables[swipe_id]），
//   读写走 script-sync.js messageVarsOf / setMessageVars（导入的消息原值在 st.variables，读时两处都认、第一次写时提升出来）。这一格里 MVU 管这几个键：
/**
 * @typedef {Object} MvuData   一楼一个候选的楼层变量里 MVU 的部分（其余键是别的脚本写的，MVU 只换自己的键、其余留着）
 * @property {Object} stat_data     当前值（给别人读的就是它）。值可能是 [值, "说明"]（VWD）；set / add 对 VWD 只改 [0]
 * @property {Object} schema        结构定义（type / properties / extensible / required / template / elementType…，从 InitVar 的 $meta 和 $__META_EXTENSIBLE__$ 生成；
 *                                  根上可能有 strictSet / strictTemplate / concatTemplateArray）。【必须写】：真 MVU「往前找」只认同时有 stat_data 和 schema 的楼
 * @property {Record<string, any[]>} initialized_lorebooks   读过 InitVar 的世界书 {书名: []}
 * @property {Object} [display_data]  本楼的显示版：变了的值写成 "旧->新 (原因)"，其余照抄（MVU 已标废弃，老状态栏还在读）
 * @property {Object} [delta_data]    只含本楼变了的值，格式同上（已废弃）
 */
// 什么时候写（只在本地算，【绝不发模型请求】；时机照 MVU，见 ui/mvu-sync.js 文件头）：生成开始 = 初始化检查；用户消息发出 = 初始化检查 + 处理这一楼；
//   回复写完（含新候选、停止留下的半截、手动模式贴回来的）= 处理这一楼；第 0 楼换开场白（新对话 / 翻页）= 按这个开场白重算第 0 楼。
//   换到已有候选、编辑原文、删楼、分支都【不重算】（同 MVU：换候选用那个候选自己那份；编辑后 MVU 要用户手动「重新处理变量」；删楼后剩下的楼本来就对；分支连变量一起拷）。
// 「往前找」（mvu.js lastValidIndex）：处理第 i 楼时起点是 [0, i) 里最后一个「当前候选的楼层变量同时有 stat_data 和 schema」的楼（第 0 楼用自己）；
//   找不到 = 这个存档不用 MVU，什么都不写。真 MVU 的自动清理会清掉老楼的状态，从酒馆导进来的存档老楼可能是空的，靠这条找回去。
// 只对用 MVU 的存档生效（ui/mvu-sync.js mvuWanted）：生效的世界书里有 [InitVar] 条目（标题含 [initvar]，不分大小写，关着的也算），或卡启用的脚本引用了 MagVarUpdate，
//   或聊天里已经有 MVU 状态。不满足时一个字段都不写——不用 MVU 的存档形状不变、每楼零开销。
// 草稿：第 0 楼写 variables 不算动过（state.js draftPristine 本来就放过 variables），所以导入 MVU 卡、翻开场白都不建档。
// 往返：备份 / 镜像 / 分支 / chatSig / 酒馆 .jsonl 全跟着楼层变量走（data-inventory.js chat 那一条），形状和真 MVU 一样，导出去真 MVU 认得、导进来接着算。
// 不发给模型、不碰记忆（改楼层变量不作废摘要）；前端卡 / 脚本照旧能用 getVariables({type:'message'}) 读写这一格（下一批再加 Mvu 对象和事件）。
// 读接口（mvu.js，给下一批：模板 getvar、Mvu.getMvuData、状态栏、宏）：mvuDataAt(chat, i) / statDataAt(chat, i) / latestStatData(chat)（往前找、返回副本）、
//   getByPath(obj, lodash 路径) / getValue(obj, 路径, 默认)（VWD 取 [0]）、mvuDataOf(msg)（只看这一楼）、chatHasMvu(chat)。
//
// ── 第二批（2026-12，脚本侧；上面「编辑原文不重算」一句被这里改掉了，以这里为准）──
// 给卡脚本和前端卡的 Mvu 对象和事件、认出 MVU 本体、沙箱全局 z / YAML / klona、parent 遮蔽、占位符、前端卡同步读变量、编辑后重算。【没有新的存储字段】。
//   · 两遍（ui/mvu-sync.js 文件头）：宿主先同步算一遍（没有监听器，和回复 / 编辑同一次落盘），再请这张卡的脚本沙箱带着卡脚本的监听器从同一个起点算一遍
//     （script-host.js requestMvu：宿主 → 沙箱 {kind:'mvuRun', id, op:'run'|'init', …}，沙箱 → 宿主 {kind:'mvuDone', id, ok, results:[{variables, content?}|null]}），
//     按楼核对没变才盖上去。沙箱没起来 / 不用 MVU / 15 秒超时 / 报错 / 被拆 / 保险箱锁着 = 第一遍的结果留着。一次只在途一遍、排着的合并（从最早那楼起）。
//     沙箱里跑的是内联进去的同一份 mvu.js（mvuFactory / mvuFormatsFactory 自包含工厂，toString 进 srcdoc；只有用 MVU 的卡的沙箱才带）。
//     发送时拼提示词之前最多等第二遍 1.5 秒（mvuSettling）。
//   · 事件：Mvu.events = mvu.js MVU_EVENTS（mag_variable_initialized / _update_started / mag_command_parsed / _update_ended / mag_before_message_update / 已废弃的 mag_variable_updated），
//     加只给 MVU zod 的 *_for_zod 三个；沙箱里依次 await 每个监听器（script-stub.js fireAwait），原地改 variables / commands 生效。
//     前端卡里没有这条流程：第二遍结束后宿主给前端卡发一次 mag_variable_update_ended（先推变量副本），状态变了的楼重画。
//   · 占位符：用 MVU 的存档里 assistant 楼处理完在正文末尾加 '\n\n<StatusPlaceHolderImpl/>'（和回复同一次写入，不打「原文改过」）；发给模型前去掉 '\n<StatusPlaceHolderImpl/>'（chat.js generateReply 的 wire）。
//   · 【和真 MVU 有意不同】编辑了某楼原文（chat.js applyMessageEdit、setChatMessages 改正文）：从这一楼起到最后一楼依次重算（mvu-sync.js mvuEdited → mvu.js recomputeFrom），
//     只动各楼当前候选那一格的 MVU 键，非 MVU 的键留着；手动用 replaceMvuData / 楼层变量接口写进去的状态会被这次重算盖掉。第 0 楼 = 按开场白重新初始化。不用 MVU 的存档零开销。
//   · 认 MVU 本体（mvu-detect.js）：远程 import 地址里有 MagVarUpdate（一行 import 的脚本整个不跑；还有别的代码就只去掉那几条 import）、或整份打包代码；状态点「运行中：MVU：内置实现」。
//   · 前端卡的变量副本（ui/frame-host.js「前端卡的变量副本」）：getVariables / getAllVariables / Mvu.getMvuData 在前端卡里同步读；建 iframe 时给一份
//     （render.js buildFrame → getFrameData：{vars: {len, lastVisible, chat, global, character, msgs: {楼号: 楼层变量}}, mvu}），之后推增量 {kind:'vars', vars}。
//     楼层变量只带第 0 楼、本楼、最后 12 楼和之后变过的楼，别的楼读到 {}。
//   · 前端卡的聊天副本（2026-12-15）：getChatMessages / getLastMessageId 在前端卡里也同步返回（同酒馆助手；以前是 Promise，
//     `getChatMessages(id)[0].message` 这种不 await 的写法会报错）。getFrameData 多给 chat: 每楼 {message_id, name, role, is_hidden, message, extra,
//     swipe_id, swipes?, hasData?}（ui/frame-host.js frameChatItem：不带 data；只有一个候选时没有 swipes，多个时当前那格是 null，桩用 message 补回；
//     hasData = 这一楼当前候选有楼层变量）。有了它 render.js 不再在 getContextSnapshot 的 chat 里重复发正文，桩用副本现拼 SillyTavern.getContext().chat
//     （所以它也会跟着更新了）。增量随 {kind:'vars'} 走：vars.chatMsgs = {楼号: 一楼}（按楼的绝对值，不是 splice），楼数变少靠 vars.len 截。
//     data 取自上面的变量副本（不在副本里且 hasData 的楼读到 {}，每个 iframe 记一次日志）。范围写法 / 筛选 / include_swipes 形状只有一份：
//     script-sync.js chatReadFactory（自包含，两个桩都内联它，宿主 RPC 的 getChatMessages 也用它）。没有 chat（宿主没给）时两者退回 RPC。
//   · parent 遮蔽：前端卡里 window.parent（裸写的 parent）= iframe 自己；top 换不了（不可伪造）。安全边界不变（没有 allow-same-origin）。
//     脚本（2026-12-17 起只有直通模式）不遮蔽，window.parent.Mvu 一类写法靠桩把全局挂到主页面上（见 ScriptTrust）。
//   · 复核后（2026-12-11）：updateVariables 有墙钟预算（opts.budgetMs，默认 1500；recomputeFrom 整串 ctx.chainBudgetMs 默认 3000），数学 / 解析都有上限；
//     「这张卡用 MVU」只看卡自己的书和脚本（mvu-detect.js cardUsesMvu），全局书不算；greetingInit 在副本上算、没算成不动原来的；
//     脚本 setChatMessages 改正文触发的重算同一楼 2 秒内最多 3 次；requestMvu 超时回 {ok:false, timeout:true}（mvu-sync 记下没补上的楼，下一遍一起算）。

// ───────────────────────────── 卡脚本的世界书接口和世界书事件（2026-12；src/worldbook-format.js 纯函数，src/ui/worldbook-host.js 宿主，script-stub.js「世界书」） ─────────────────────────────
// 【没有新的存储字段】，写的就是现成的卡的 worldEntries 和全局记录里的 books（ExtraBook）。WorldEntry 上可能多出几个扫描器不用、原样往返的字段：
//   vectorized / sticky / cooldown / delay / group / groupOverride / groupWeight / useGroupScoring / automationId / extra（extra 只收能 JSON 化的普通对象，≤ 50 KB）。
// 沙箱里的函数（名字、签名照酒馆助手）：getWorldbookNames / getGlobalWorldbookNames / getCharWorldbookNames / getChatWorldbookName（同步，读副本 M.ctx.worldbooks）、
//   getWorldbook / createWorldbook / createOrReplaceWorldbook / deleteWorldbook / replaceWorldbook / updateWorldbookWith / createWorldbookEntries / deleteWorldbookEntries /
//   rebindCharWorldbooks / rebindGlobalWorldbooks / rebindChatWorldbook / getOrCreateChatWorldbook，旧接口 getLorebooks / getCharLorebooks / getCurrentCharPrimaryLorebook /
//   getChatLorebook / setChatLorebook / getOrCreateChatLorebook / setCurrentCharLorebooks / createLorebook / deleteLorebook / getLorebookSettings / setLorebookSettings /
//   getLorebookEntries / replaceLorebookEntries / updateLorebookEntriesWith / setLorebookEntries / createLorebookEntries / deleteLorebookEntries。
//   RPC：wbGet(书名, 'new'|'old') / wbReplace(书名, 条目, 格式) / wbCreate(书名, 条目, 格式, 'create'|'replace') / wbDelete / wbRebindChar / wbRebindGlobal / wbChat / wbSettings / wbSetSettings。
//   前端卡 iframe 里没有这些（白名单里没有）。
// 【写入范围，有意和酒馆不同】只写当前卡自带的书、【只】绑定到当前卡（scope 'cards' 且 cards 恰好就是 [当前卡]）的额外书；
//   「所有聊天」的书、只绑别的卡的书、同时绑了别的卡的书只读（能读）。
//   新建的书 = 额外书，只绑当前卡，带 ExtraBook.byScript = 当前卡 id；每张卡的脚本最多建 20 本、合计 16 MB。
//   整本删只删带 byScript（这张卡的脚本自己建的）的书；用户自建 / 导入的书只能删里面的条目——这张卡的脚本第一次删某本用户书里的条目、或一次删掉一半以上时，
//   除了脚本日志还弹一条提示（一张卡一本书一次会话一次）。改绑定只能在当前卡已绑的书之间解绑、primary 只能是卡自带那本或 null；
//   全局绑定、扫描设置、聊天绑定一律拒绝（我们没有聊天绑定的书）。拒绝 = Promise reject + 脚本日志里写原因。所有写入都先校验完再改，失败零改动。
// 写回 = 按 uid 三方合并（worldbook-format.js mergeScriptEdits）：沙箱把脚本读到时的原样一起发回来（base），宿主以存储里现在的条目为底，
//   只落下「脚本相对 base 改过的字段 / 增删的条目」；不删旧键、不收窄类型（我们不认识的 characterFilter / triggers / displayIndex / extensions……都保住），
//   读到写回之间用户改的字段不被冲掉、用户删的条目不复活、用户后加的条目留着；「世界书」页里有输入框拿着焦点时这次写回不删条目（记日志）。
//   不变式：读 → 原样写回，存储里的条目和导出的世界书文件逐字节不变（新旧两套接口）。
// 保护：闸门关着 / 只读 / 停止保存 / 恢复中 / 正在切换 / 换了卡 → 不写；每张卡 10 秒最多 20 次写；一本最多 2000 条、一条正文最多 20 万字、整本 JSON 最多 4 MB、
//   关键词每组最多 200 个；危险键丢掉。条目按 uid 原地换内容（数组原地 splice）然后 save()，「世界书」页开着时重画推迟到焦点离开（用户正在改的字段以用户为准）。
// 强制激活按「卡 + 存档」记，换了就清，只改那一次扫描用的副本。沙箱在 WORLDINFO_ENTRIES_LOADED 的监听器从无到有 / 从有到无时报 wbListen，没人听时真发送不请求沙箱。
// 事件：WORLDINFO_ENTRIES_LOADED（真发送前，等沙箱监听器最多 1.5 秒，computePrompt 的 opts.wiEntries；预览不等）、WORLD_INFO_ACTIVATED（真发送后）、
//   WORLDINFO_UPDATED（脚本写了书之后）、WORLDINFO_FORCE_ACTIVATE（脚本 / 前端卡 eventEmit → 下一次真发送的扫描里强制激活）。见 ui/worldbook-host.js「世界书事件」。

// ───────────────────────────── 提示词模板和酒馆助手的变量宏（2026-12；纯逻辑 src/prompt-template.js + src/template-pass.js + macros.js substituteMacroLike + src/yaml-dump.js，接线 ui/pipeline.js） ─────────────────────────────
// 重型卡在世界书 / 预设 / 角色描述里写 ST-Prompt-Template 扩展的 EJS（<% if (getvar('stat_data.好感度') > 50) { %>…<% } %>）和酒馆助手的 {{get_/format_…_variable::路径}}。
// 【没有新的存储字段】：只读现成的数据（存档变量 local、全局变量 global、楼层变量 ChatMessage.variables、角色卡变量 cardvars），只改「这一次发出去的文字」。
// 安全：模板是卡作者写的代码，在主页面里算——自己写的解释器（不用 eval / Function / import / <script>），只认白名单里的名字和方法，
//   __proto__ / constructor / prototype 和对象原型上的名字一律拒绝，步数 / 调用深度 / 嵌套深度 / 字符串 / 数组 / 输出都有上限（LIMITS）。完整清单在 prompt-template.js 文件头。
// 时机（照 酒馆 1.19.0 + 酒馆助手 + ST-Prompt-Template 的事件顺序）：
//   ① 世界书扫描之前（扩展的 WORLDINFO_ENTRIES_LOADED）：prepareWorldEntries——特殊条目拿走、@@if、@@preprocessing 先算模板（算出的字参与扫描）、@@private、@@activate / @@dont_activate、
//      开头的 @@ 行去掉（酒馆自己就去掉）。不用这些写法 = 原数组原对象。
//   ② 拼装（assemble.js，酒馆自己的宏在这里）。聊天正文里的 <% … %> 在发送侧正则之后去掉（扩展默认的「生成时忽略消息里的模板」= stripChatTemplates）。
//   ③ 最终提示词（templatePass）：先换酒馆助手的变量宏（GENERATE_AFTER_DATA），再把每条消息当一个模板算（CHAT_COMPLETION_SETTINGS_READY）。
// 只有 RP 的拼装（ui/pipeline.js computePrompt，含「拼装」页预览、重新生成）走 ①②③。手机聊天读不到 RP 的变量：世界书照 ① 去装饰器（条件当没算成），
//   每条消息里的模板整块去掉（stripTemplate），绝不发源码。外置记忆的压缩请求只发聊天正文，不处理（见 NOTES）。
/**
 * @typedef {Object} TemplateFailure   一块没算成的模板（evaluateTemplate 的 failures[i]）
 * @property {number} pos          这块的第一个标签在送进去的文字里的位置
 * @property {'unsupported'|'error'|'limit'} kind   不认识的语法 / 名字；算的时候出错（相当于 JS 抛异常）；超出上限
 * @property {string} reason       给人看的原因（「暂不支持「setvar」」……）
 * @property {string} [what]       不认识的名字（setvar、getwi……），给报告和日志点名
 *
 * @typedef {Object} TemplateResult    evaluateTemplate(text, env, {budget}) 的结果
 * @property {string} text         算完的文字（没算成的块整块去掉）
 * @property {boolean} evaluated   false = 文字里没有「<%」，原样返回
 * @property {({start:number,end:number}|{pos:number,str:string})[]|null} pieces   输出由原文的哪几段 / 哪个标签算出的值拼成（template-pass.js 拿它对回出处）
 * @property {TemplateFailure[]} failures
 * @property {number} regions      一共几块
 */
// env = makeTemplateEnv({chat, variables, user, char})：一次拼装（一个阶段）一份；variables 是存储的副本（getvar 默认读：全局 → 存档变量 → 最后一楼的楼层变量，浅合并；
//   最后一楼没有变量时拿它前面最近一个有变量的楼的，盖上它自己的——扩展的 clonePreviousMessage；和 MVU 的「往前找」不同，不要求 stat_data / schema）。
// budget = newBudget()：一次拼装里所有模板共用的账本 {steps, max, ms, maxMs}——步数和花在模板上的毫秒数（LIMITS.passMs，只数模板自己的时间）；
//   单块 LIMITS.regionMs、单段 LIMITS.textMs 另有墙钟上限，超了按「没能算」（kind 'limit'）。templatePass / substituteMacroLike 从不抛错（出错的块 / 宏去掉、进日志）。
// 出处（AssembledMessage.sources[i]）多一个可选标记：被模板 / 变量宏改过、或在 ① 里预处理过的段 → label 末尾加「（模板）」、template: true。
//   逐段对不回去（一个 if 跨了两段）时整条消息并成一个出处（同 assemble.js 宏跨段的 collapse）。
// 日志（AssembleLogEntry，「拼装」页的拼装日志）：算了几条 info；每条消息「第 N 条消息（哪一段）里有 k 块模板没能算，已整块去掉」warn；特殊条目 / @@if / 预处理 / 不支持的装饰器 / 聊天正文过滤各一句。
// 酒馆助手的变量宏 substituteMacroLike(text, vars)：vars = {message, chat, character, preset, global}，每项是表或返回表的函数；message = latestMessageVars(chat)
//   （最后一个当前候选的楼层变量是对象的楼）、chat = 存档变量 local、global = 全局变量、character = cardvars 的 character（没写过 = 卡文件里带的）、preset = {}（我们没有预设变量）。
// （第一批时不支持的 setvar 一家、getwi / getchr / getprp、[GENERATE:…]，第二批起支持了，见下）
// 第二批（2026-12-11）：
//   写变量 setvar / incvar / decvar / delvar / insvar（各带 Local / Global / Message 别名；delvar 的别名照文档是 (key, index, options)）、patchVariables、getvar 的 withMsg。
//   【写变量会话】createVarSession({commit}) → 一次拼装一个；makeTemplateEnv({…, session}) 每造一个 env 都从存储拷副本、把会话里的操作按顺序重放（同一次拼装里先写后读）。
//   操作 VarOp = {scope: 'local'|'global'|'message'|'initial', msg?: 楼号, keys: string[]|null（null = 整张表）, idx?: string（index 选项）, value?: 纯数据, del?: true}；
//   'cache' 范围的写只改这个 env 的缓存、不记操作；'initial' 只在这次拼装里有效、不落盘。
//   落盘 flushVarSession(session, {variables, chat, setMessageVars, sanitize})：只有 commit 的会话才做；local / global 应用完换掉 state.variables 的那张表，
//   楼层变量写到 chat[楼号] 的当前候选（最后一楼的基底 = generationMessageVars，即扩展「把前一份拷进最后一楼」之后的样子），都先过 vars-ops.js sanitize。
//   pipeline.js computePrompt 在 templatePass 之后调用；预览的会话直接扔掉。上限：LIMITS.writes / globalWrites / valueBytes。
//   读：getwi / getWorldInfo、getchr / getchar / getChara、getprp / getpreset / getPresetPrompt、evalTemplate（readers = {entries, card, presetPrompts, substitute}，
//   只给当前卡、这次生效的书、当前预设）；取到的内容再套模板时嵌套最多 LIMITS.nest 层、一次拼装最多 LIMITS.nestedCalls 次、条目引用自己（含绕一圈）= 失败。
//   生成侧特殊条目：prepareWorldEntries 的结果多一项 special = [{entry, kind: 'before'|'after', idx?, cond?}]（关着才生效，或 @@always_enabled）；
//   templatePass 的 opts 多 special / substitute，把它们算好接进消息（[GENERATE:BEFORE] 第一条最前、[GENERATE:n:…] 第 n 条前后、[GENERATE:AFTER] 最后一条末尾）。
// 仍不支持（遇到 = 那块没算成 / 条目拿走不发）：define、execute、activewi 一类、injectPrompt 一类、getqr、渲染侧的 [RENDER:…] / @@render_* / @@iframe / @@message_formatting、
//   @INJECT（扩展默认关）、[InitialVariables] / @@initial_variables、@@preload / @@only_preload / @@dont_preload、消息渲染时的模板。接缝：KNOWN_UNSUPPORTED、UNSUPPORTED_DECORATORS。
// 预览（「拼装」页那份，pipeline.js refreshPreview）：拼装页看得见时停顿 300 ms 再拼、打开时补拼；看不见时打字不拼，别的变化只在「世界书」页开着或有上下文上限时拼；不拼时照样在 150 ms 后重画右侧当前页签（只省拼装、不省重画）。
//
// ═══ 补记：引用消息（2026-12-15；纯逻辑 src/phone-quote.js，界面 chat-room.js「引用消息」一节，样式 phone.css 末尾；私聊群聊同一套）═══
//   PhoneMessage.quote? = {id, role: 'user'|'assistant', from?, text}：id = 被引用那条消息的 id；role / from（群里 assistant 才有，卡 id）= 被引用的是谁说的；
//     text = 原文快照（空白压成一个空格，按码点截到 QUOTE_TEXT_MAX = 80；表情气泡 = 「[表情:名字]」，图片 / 搜来的图 = 「[图片]」，转账 = 「[转账]」，外卖 = 「[外卖]」）。没有引用不写字段。
//     被引用的原消息之后被删 / 改：引用条照旧显示快照，不联动。名字不存：界面按现在的名字现算（我 = 手机个人资料的网名，没有就「我」；对方 = 备注 / 卡名，群里按 from 的卡名）。
//     读入清洗 normalizeQuote（phone-data.js normalizeMessages）：形状不对 = 丢掉 quote、消息本身留着；system 行上的不认。跟着消息进备份 / 镜像，不需要别的逻辑。
//   用户引用：触屏把气泡往左滑过 56px 松手、或长按 / 右键菜单「引用」（data-fk msg-quote）→ 内存里的 quoteDraft，输入框上方引用条（data-fk quote-bar / quote-cancel）。
//     发送时 sendUserText(id, text, {quote}) 挂在这次发出的【第一个普通文字气泡】上（表情 / 转账 / 外卖 / 图片气泡不带）；没打字点发送 = 和空发一样，引用条留着；发成功才清。
//     换会话 / 离开会话清掉，不落盘。系统行（群通知、扣款、拍一拍）没有菜单也不能滑，所以引用不了。气泡里正文上方画 .ph-quote（名字 + 两行截断文字），点它 = 滚到原消息闪一下（找不到就什么都不做）。
//   角色引用：固定规则 QUOTE_RULE（phone-prompt.js fixedRules 的 quoteRule，排在 patRule 后面，平时 / 自动请求都拼，私聊群聊同一版），跟 PhoneRecord.rules.quote 走（默认开，
//     ALL_RULE_IDS / RULE_IDS 多了 'quote'，Me →「聊天设置」→「规则」多一行 rule-quote）。标记：一行开头 [引用:原文片段]（全角括号 / 冒号也认）后面接正文。
//     splitReply(text, {quote: true}) 只认【气泡开头】：去掉标记，片段（≤ 80 字）记在这行第一个普通文字气泡的 quoteQ 上；一行只有标记 = 挂到同一批里同一个说话人的下一个文字气泡，没有就丢；
//     quote 选项不给 / false = 不认（纯函数的默认），但 phone-gen.js 恒传 true：「引用消息」开关【只管教不教模型】（拼不拼 QUOTE_RULE），规则关着回复里的标记照解析。phone-gen.js 回复结束后调 attachQuotes(bubbles, 这次回复之前的消息（重新生成时不含要被换掉的那批）)：
//     从新到旧最多看 QUOTE_SCAN_MAX = 500 条 user / assistant 消息，第一条「原文包含片段」（忽略空白差异）的 = 原消息，quote 取它的快照；找不到 = 静默当普通消息。quoteQ 一律去掉。
//     它只改显示、不花钱、不改别的状态，所以平时 / 重新生成 / 自动请求里都解析。
//   发给模型的历史：不看规则开关（关着也一样），带 quote 的消息（谁发的都一样）写成「[引用:快照]正文」（群里角色行 =「名字：[引用:快照]正文」，快照里的「]」换成全角「］」）；
//     没有 quote 的消息 = 请求和没有这个功能时逐字节一样（规则开着时第一条 system 多一条规则文字是预期的；规则关着 = 只是第一条 system 里不拼 QUOTE_RULE）。「拼装」预览走同一条路；收藏（phoneDoc）不含引用。

// ═══ 补记：聊天室只画最近一段（2026-12-15；chat-room.js ROOM_WINDOW / ROOM_STEP / loadMore / ensureDrawn，样式 phone.css `.ph-chat-more`）═══
//   render() 只画「画出来的」消息（过滤掉重新生成时被换掉的、逐条冒出来还藏着的之后）里的最后 winN 条：进会话 / 离开会话复位成 ROOM_WINDOW（80）；同一会话里的普通重画保持当前值。
//   只管显示：存储、getSession、发给模型的历史、select.ids（按「会话里还有没有」清，不按画没画）、转发 / 截图（从会话数据取）都不受影响。窗口第一条一定当一组的开头（带头像），前面一定带日期条。
//   往上翻：scroll 到离顶 ≤ 200px 且上面还有 = 自动补 ROOM_STEP（80）条（loadMore，防重入，按 offsetTop 记住第一条可见气泡、画完挪回原处）；顶上的 `data-fk="room-more"` 占位不是按钮，补完 / 短会话没有。
//   不在底部时来了新消息，winN 跟着加（窗口起点不动）；贴着底部时窗口随新消息往后滑。
//   跳到某条消息（点引用条 jumpToQuoted；openRoom 带 focus = 收藏页 / 搜索命中 / 通知）：先保证它画出来——ensureDrawn(消息 id) / render 里按 focus 把 winN 加大到「它到末尾的条数 + ROOM_CONTEXT（20）」，再 flashBubble。消息已经不存在 = 什么都不做。

// ═══ 补记：转发聊天记录（2026-12-15；纯逻辑 src/phone-forward.js，界面 chat-room.js「多选、转发、截图」一节，样式 phone.css 末尾；私聊群聊同一套）═══
//   PhoneMessage.forward? = {from: string, items: Array<{role: 'user'|'char', name: string, text: string}>}，只在 role 'user' 的消息上，那条消息的 content = ''（正文为空）。
//     from = 来源会话【当时】的显示名（私聊 = 对方的备注 / 卡名，群 = 群名 / 没群名时成员名字拼起来，chat-ui.js chatName 那套）。
//     items = 选中的消息按【原聊天里的先后】（会话数组顺序，不是勾选顺序），只有 user / assistant（日期条、通知条不能选）：
//       role：'user' = 我说的，'char' = 对方 / 群成员说的；name = 当时显示的名字（我 = 那个会话的「我的姓名」→ 手机网名 →「我」；对方 = 私聊的备注 / 卡名，群里 = 成员卡名）；
//       text = 文字气泡的原文（带引用的只取正文，引用块不带）；非文字按种类给占位：图片 / 搜来的图「[图片]」、表情「[表情:名字]」（取不到名字「[表情]」）、
//       转账「[转账 ¥金额]」、外卖「[外卖]」、被转发的转发卡片「[聊天记录]」。图片本身不跟着转发。
//     存快照、不联动：原消息之后删了改了，转发卡片不变；名字也是当时的。默认不写字段（不是转发的消息上没有 forward）。
//     读入清洗 normalizeForward（phone-data.js normalizeMessages）：不是对象 / from 不是字符串 / items 不是非空数组 / 任一成员不是对象、role 不认识、name 或 text 不是字符串
//       = 整个 forward 丢掉、消息本身留着（会话照常打开，那条画成空的）。system / assistant 上的不认。不设条数上限（用户定的），所有处理对 items 都是一次线性扫描。
//   写：多选里点「转发」→ 选一个别的会话（私聊或群，不含当前这个；角色卡删了的不列）→ phone-store.js sendForward(目标, forward) 写【一条】用户消息
//     （时间同发消息：不早于最后一条 + 1 秒；不顺手标已读）→ chat-room.js startReply(目标)：和用户平时发一条消息完全一样（忙就排进 replyQueue、执行隐藏标记、不算自动请求、
//     不计每日次数、没有总超时；目标没开着 → 回复到了算未读、弹顶部通知）。只读 / 停止保存 / 正在恢复：toast 原因，不写不发。卡删了的目标：requireUnlocked 拒绝。
//   发给模型（历史里这条用户消息的内容），【只由 forwardPromptText 一个函数生成】，平时请求、自动请求、「拼装」预览都经 phone-prompt.js historyMessages 走它，逐字节一致：
//       [转发的聊天记录｜来自：<from>]
//       <name>：<text>
//       ……（每个条目一行；条目里的换行压成一个空格；from 里的「]」换成全角「］」）
//       [转发结束]
//     和相邻的用户消息一样按「相邻同角色合成一条」并进历史。不加新的固定规则、不教模型转发；模型回复里类似的标记不做任何解析。图片不发给模型，只有占位文字。
//   其余消费方（都按「这是一条转发」处理，不读 content）：
//     会话列表预览 / 顶部通知 / 未读预览 previewOf =「[聊天记录]」；引用这条 quoteSnapshotText =「[聊天记录]」；收藏页 favoriteItems text =「[聊天记录] <from> 的聊天记录」（forwardFavText）；
//     聊天搜索 searchableText = forwardSearchText（来源 + 每条「名字：内容」）；「你上一批回复发出时对方又发了这些」= 「[聊天记录]」；
//     群消息并进成员私聊（phone-group.js groupEvents）= 一行「… 我：[聊天记录]」占位（不展开全文：事件行一行一件事）；关联存档是 RP → 手机方向，不涉及。
//     菜单：没有「编辑」（editMessage 对 forward 不改），「复制」= forwardCopyText（标题一行 + 每条「名字：内容」）；删除 / 收藏 / 引用照常。
//     备份 / 恢复 / 镜像：字段跟着会话整份走，里面只有名字和文字、没有卡 id，恢复不用换算；会话判重的签名（phone-backup.js sessionSig，role / content / at / from）不看 forward。
//   界面：卡片 data-fk msg-fwd（标题 fwd-title、预览行 fwd-line ×≤3、页脚「聊天记录」），点开 = 页内弹框 chat-forward-detail（fwd-list / fwd-item，关闭 chat-detail-close）。
//   多选（只在内存）：菜单 msg-multi；勾选框 sel-check:<下标>；标题 sel-count「已选 N 条」；底栏 sel-forward / sel-shot / sel-cancel；选人弹框 chat-forward-dialog（fwd-target:<会话 id>、fwd-cancel）。
//     后退键层：chat-app.js chatLayers 在 'room:<id>' 后面接 chat-room.js roomLayers() = ['select', 'shot']。
//   截图（不生成图片，只拼装展示）：data-fk shot-view（里面 shot-msgs，气泡同一个 bubbleRow 画）、提示 shot-tip（1.5 秒后藏起来）；不发请求、不写存储；点一下 / 后退 / Esc 退出并退出多选。

// ───────────────────────────── 补记：关于 Juttu 页 / 手动检查更新（2026-12-15）
//   手机 Settings 的「安装到主屏幕」和「清空所有数据」两页合成一页 SETTINGS_PAGES 的 id=about「关于 Juttu」（本地版、网页版都有），从上到下：安装到主屏幕（只网页版）/ 版本与更新 / 清空所有数据。
//   版本号：打包时 scripts/pack-web.mjs 往页面写 <meta name="juttu-version" content="2026.12.15 · 830597f">（提交日期 · 7 位短哈希；git 不可用时用 CF_PAGES_COMMIT_SHA + 构建当天；都没有就不写）。
//     没有这个 meta（本地版直接跑源码）= 界面显示「版本：本地版」且不出「检查更新」按钮。
//   src/pwa.js checkForUpdate(): Promise<'latest'|'update'|'offline'|'unsupported'>
//     latest 已是最新；update 有新版等着（getPwaState().updateReady 已为真、已发 change）；offline 没连上 / update() 抛错 / 新版没装成 / 超过 20 秒；
//     unsupported 没有离线缓存可查（本地版、浏览器不支持、这个网址没有 sw.js）。已有 waiting 的新版直接返回 update。不固定 sleep：盯着 installing 的 statechange。
//   有新版 = 红点（setSettingsBadge('about', updateReady)：菜单行、桌面 Settings 图标、顶栏手机图标）+ 「关于」页里的「更新」按钮（data-fk=pwa-update）；原来的顶部更新横条 #pwa-update-banner 和 body.pwa-has-update 已删。
//
// ── 补记：更新日志（「关于 Juttu」页，2026-12-15）──
//   文件：项目根 changelog.md（用户发版时手写；进 .gitignore 白名单、scripts/pack-common.mjs PAGE_FILES，所以网页版 / 离线缓存清单 / zip 都带；本地版服务按静态文件直接给）。
//   写法：「## 标题」= 一个日期块（约定 2026.12.15，不强求）；标题下每个非空行 = 一条内容（纯文字）；标题下面没有任何内容行 = 留空，显示「不告诉你」；「//」开头的行是注释；第一个标题之前的内容不显示。
//   src/changelog.js  parseChangelog(text) → Array<{date: string, lines: string[], blank?: true}>；导出 BLANK_TEXT = '不告诉你'（唯一定义处，界面共用）
//     按标题字符串从大到小；同名标题合并（保持文件里的先后）；没有内容行（含只有注释）的标题 = {date, lines: [], blank: true}（界面当一条 BLANK_TEXT 画）；输入截到 200 KB / 5000 行 / 每行 2000 字；非字符串 → []，不抛错。
//   src/ui/changelog-ui.js  changelogSection() → HTMLElement（tab-misc.js renderAboutPage 挂在 versionSection() 后）
//     <details> 默认折叠；不展开不取文件，第一次展开 fetch('changelog.md') 一次并记在内存；内容画在带边框的框里（about-log-list，框样式同记忆页 .mem-box，有 max-height、超出滚动），按日期成组 about-log-day：组内每条一行靠左 about-log-item，组尾一行「——日期」靠右 about-log-date（class dim；留空的日期 = 组内一条「不告诉你」+ 日期行）；每页最多 10 条内容行（留空算 1 条），按日期装页、不把同一个日期拆到两页，单个日期自己超过 10 条就独占一页；多于一页才有翻页（about-log-pager，在框外）；
//     一个标题都没有 / 取失败 → 只显示一句「不告诉你」（about-log-empty，没有翻页）；展开状态和页码在模块变量里，重画不丢。data-fk：about-log、about-log-list、about-log-day、about-log-item、about-log-date、about-log-pager、about-log-prev / -next / -page、about-log-empty。
//   聊天气泡（2027-01-01，以这几行为准）：内容行以 ">" 开头 = 左边的气泡（对方），以 "<" 开头 = 右边的气泡（自己）；符号后第一个冒号（全角半角都认）前是名字、后是话，没有冒号 = 没名字；话是空的整行忽略。
//     所以 lines 的每一项是 string | {text, side: 'left'|'right', name?}。界面：气泡 about-log-bubble（data-side）、名字 about-log-bubble-name（连着的同边同名只写一次）；一个气泡算一条内容；全是纯文字。

// ═══ 补记：跟随现实时间（timeHint 的新含义，2026-12-15；判断 src/phone-data.js followsRealTime，拼装 src/phone-prompt.js，自动请求 src/ui/phone/phone-gen.js sessionAutoBlocked，界面 chat-room.js / chat-list.js / chat-find.js / me-preset.js，样式 phone.css 末尾）═══
//   冲突以这里为准。推翻的旧说法：ChatPreset.timeHint「只是在最后加一句现在是…」、补记 C「timeHint 只管历史分隔行和最后一条 system 里的时间」、
//   「主动消息、约定」一节「约定开着时最后那条 system 一定有现在是……（即使预设关了 timeHint）」、phone-prompt.js 旧注释「有日程时也带」。
//   字段：ChatPreset.timeHint 名字、默认（true）、存储 / 导入导出 / 备份都不变。界面上改叫「跟随现实时间」（me-preset.js，data-fk 仍是 me-preset-timeHint）。
//   「关着」= 会话实际用的那套预设（解析链同 resolvePreset）存着 timeHint === false：followsRealTime(record, session) → false（session 可以是会话或目录条目，只看 presetId）。
//     跟着预设走：用同一套的会话一起变。私聊群聊完全一样，没有特例。
//   关着时发给模型的（buildPhonePrompt 纯函数自己按 preset.timeHint 判断，不看调用方传了什么）：
//     - 不带最后那条 system 里的「现在是…」和「这次对方隔了多久才回」；历史里不插时间分隔行。
//     - args.forceTime、args.calendarNote 一律无效：不带「现在是…」，也不带日程那段（日程写的是绝对时间，没有「现在」就没意义）。
//     - 不教约定规则（第一条 system 里不拼 appointRule）。phone-gen.js 把「约定开着」（ruleOn / appoint）算成假的，所以回复里的 [约定:…] 照「记日程」规则开关关着时处理：
//       splitReply 照旧把这一行去掉、不显示，也不存进日历（不当普通文字显示）。平时 / 自动请求一致，前缀照旧逐字节相同。
//     - 拉人后接话的说明（phone-group.js memberChangeNote）不写「现在是…」那句（timeText 传 ''）。
//     - 别的固定规则、预设条目正文（包括「留意时间」这种用户自己的文字）、历史内容一概不变。
//   关着时自动的（花额度的规矩不变，这是「多一种不发的理由」，不是新路径）：
//     - 主动消息、日历到点对这个会话不自己发。理由只写在一处：phone-gen.js sessionAutoBlocked(kind, session)（kind 为 'proactive' / 'calendar' 时看 followsRealTime；
//       原因字符串 AUTO_TIME_OFF），phoneAutoBlocked({kind, session}) 也会查它。
//     - 调度（ui/phone/phone-auto.js）在挑人之前（proactiveCandidates / dueSessions 的输入）就把这样的会话筛掉，挑完发之前按现读的会话再查一次；
//       所以不计数（autoUsage）、不推「已处理到」（handledUntil）、不写任何东西，也不占每次检查的名额。phoneReply 占手机前再查一次（只会更保守）。
//     - 朋友圈（'moments'）、头像描述、拉人后接话、拍一拍、转账、外卖、引用、转发都不受影响。
//     - 重新变回「跟随」时不补发：会让会话变回跟随的四个地方（勾上开关、会话换预设、换全局默认、删预设 / 默认预设恢复出厂）在改之前先调
//       ui/phone/phone-auto.js catchUpBeforeFollow(改完后的 record, 改完后的条目?)，把这些会话的 handledUntil 推到现在（同 me-background.js 打开「日历到点」）。
//       主动消息不用推：它本来就按「最后一条隔了 4 小时」和每天次数上限走。没管到的：恢复备份 / 导入带来的预设变化（最坏每个好友补发一次日历到点）。
//   关着时界面上（只改显示，消息的 at 照旧记录、排序照旧；phone-pace.js 的错开照旧算）：
//     - 聊天室（chat-room.js）：根节点 .ph-chat-room 打 .ph-notime → phone.css 藏掉气泡 / 转账 / 外卖 / 转发卡片右下角的 <time>（收藏星标留着）；日期条（.ph-chat-day）不画；
//       截图展示页在根节点里一起生效；转账 / 外卖详情弹框不写「转账时间」「收款时间」「下单时间」；外卖「配送中，预计 HH:MM 送达」只写「配送中」；读屏的 aria-label 不念时间。
//       通知条（出入群、拍一拍、亲属卡扣款）照旧显示。
//     - Chats 列表（chat-list.js）和 Chats 搜索命中行（chat-find.js）：这个会话那一行右边的时间格子留空（排序不变）。
//     - 不动的：日历应用里已有的事项、Me 的收藏页（那里的时间照旧）、朋友圈。
//   开着（默认）：所有请求体、存储、界面和改之前完全一样（test/phone-notime.test.mjs、browser-tests/phone-notime-ui.mjs）。

// ═══ 补记：按会话的聊天背景（2026-12-15；数据 phone-data.js normalizeChatBg，存取 ui/phone/phone-store.js setSessionBg / sessionBgImage，界面 chat-room.js「聊天背景」一节 + chat/bg-common.js，样式 phone.css）═══
//   PhoneSession.chatBg?  {img: 图片 id}   这个会话自己的聊天背景，图存在 'phoneimg:<id>'（和壁纸、聊天头像同一类，不新增存储键种类）。默认不写。私聊群聊一样。
//     取图顺序（用户定的）：会话自己的 chatBg → Me →「聊天设置」里那张默认图（PhoneRecord.wallpaper.chat）→ 主题自带的背景。不自动用角色卡的图。
//     「用角色卡的图」只是把卡头像【复制一份】存成 chatBg（存副本不是引用：以后卡换图 / 删卡，背景不变）；群聊没有这个入口。
//   读入容错：不是对象 / img 不是非空字符串 = 当没设；img 指向的图不在 / 坏了 = 显示时当没设，回落到默认（不在读档时清别的数据、不让会话打不开）。
//   谁引用谁删：phone-photo.js photoIdsOf 把 chatBg.img 算进这个会话引用的图 → 换图 / 恢复默认 / 删好友（删群）时旧图在同一个事务里删掉（和 chatAvatar 同一条路）。
//     清空聊天记录只清消息，不动 chatBg（clearMessages 不碰它）。
//   备份 / 恢复 / 镜像 / 存储占用：和 chatAvatar 完全一样——【内容】，跟着会话进备份，图进 phone.photos（同一个勾），恢复时换新 id、备份里没带图 = 去掉 chatBg；
//     本机已经有的会话恢复时不动它的背景。镜像里图写进同一个「图片/」目录；会话背景图和壁纸同一类，镜像文件夹最外层的 .nomedia 一样保护它们不进手机相册。
//   不发给模型，脚本读不到。
//   显示：聊天室根节点（.ph-chat-room）自己设 --ph-room-bg（blob 地址）和 data-room-bg="1"，CSS 取 var(--ph-room-bg, var(--ph-wall-chat, none))；
//     不去改 #phone 上全局的 --ph-wall-chat（那是 Me 里默认图的，Me 的预览也在用）。主题自带的「没设背景时的场景」规则带 :not([data-room-bg])。

// ═══ 补记：主题登记表字段（2026-12-16；src/themes.js）═══
//   ThemeInfo.desk?: 'plain' | 'joined' | 'panels' —— 手机桌面布局装饰模式，由 src/ui/phone/desk.js 经 themeDesk(id) 读；不写 = plain。
//     plain = 无装饰；joined = 同行相邻图标连包（data-join-l / data-join-r，mi vida）；panels = 全息面板 .ph-desk-panel（bubble gum）。样式在那套主题的 themes/<id>/theme.css「手机」一节。
//   公共 CSS 变量 --font-size-chat：主题可设它改聊天正文字号（现在只有 Princesse 设并读它，在 themes/princesse/theme.css）；ui/theme-link.js 把酒馆 --mainFontSize 同步写到它上。

// ═══ 补记：样式页主题列表与隐藏名单（2026-12-16；src/ui/theme.js、src/themes.js）═══
//   样式页的主题是一套一行（左预览、右「删除」「应用」，版式同锁屏 / 桌面图片）。「删除」对自带主题 = 藏起来，不删文件。
//   localStorage['smalltalk.themeHidden'] = 被藏主题 id 的 JSON 数组；空 = 不存这个键。读入经 cleanHiddenThemes 清洗（非数组 / 不认识的 id / 'default' / 重复都丢）。
//   「默认」没有删除；当前在用的那套永远显示（即使在名单里）；删当前的 = 先切回默认再藏；隐藏的 #theme-select 仍含全部主题；列表尾「恢复自带主题」清空名单（2026-12-17 删掉了这个入口，版式也改成网格 + 选择模式，见「补记：主题文件」末尾）。
//   和 smalltalk.theme 同类：这台设备的界面偏好，不进备份、不进镜像。

// ═══ 补记：主题接口变量（2026-12-16；style.css :root「主题接口」一段 + 「主题」段开头的共用规则）═══
//   原来四套非默认主题各写一条"同形"规则（选择器相同、只是值不同），现收成一条共用规则读下面的变量；主题只在自己的 :root[data-theme="x"] 里设值。
//   以后「导入主题」的变量白名单从这张表来（再加上原有的颜色 / 圆角 / 阴影 / 控件 / 字体公共变量）。
//   共用规则一律以 :root[data-theme] 开头（和 :root[data-theme="x"] 同优先级），默认主题（没有 data-theme）不受影响。
//   「不设」= :root 里写的 initial（var() 取不到 → 那条声明等于 unset：继承属性照常继承，即"像没这条规则"）；带默认值的另注。
//   变量值里写 var(--别的变量) 时，是在 :root 上取值的；--line / --accent / --panel 这类在面板或手机里被局部改写的变量，要靠共用规则里的
//   var(--x, var(--line)) 兜底在元素上取，所以这几项的"默认"写在规则里，不写在 :root。
//   标题字（.brand、#tabs button、.section-title、.bk-head、.mes_name、table.grid th）：
//     --font-heading      字体                       不设 = 继承
//     --heading-stretch   font-stretch（condensed）  不设 = 继承
//     --heading-style     font-style（italic）       不设 = 继承
//     --heading-transform text-transform（uppercase）不设 = 继承
//     --heading-tracking  letter-spacing             不设 = 继承
//     字重不在接口里（各元素原本就不同）。主题要让其中一个元素例外，就在那个元素上改这些变量（señorita 的表头、bubble gum 的 .brand、Princesse 的 .brand 大写）。
//   小标签（.badge、.mes_idx、.arch-sub、.arch-last、.arch-count、.legend、.usage-pct、.mes_swipes .swipes_counter、.an-mark）：
//     --font-label        字体                       不设 = 继承
//     --label-tracking    letter-spacing             不设 = 继承
//   当前项（.arch-card.current、.arch-chat.current、#tab-persona .persona-item.active；人设标题行同时去掉填色）：
//     --current-mark-color  左侧竖线颜色（内阴影）    不设 = 元素上的 --accent
//     --current-mark-width  竖线粗细                  :root 默认 3px
//     --current-border      边框色（底边恒为 --line） 不设 = 元素上的 --line
//   --tab-active-line   右侧面板当前页签底线颜色     不设 = 元素上的 --accent（要自己画线的主题设 transparent）
//   --focus-ring        :focus-visible 外圈 2px 线的颜色（offset 2px） 不设 = 元素上的 --accent
//   --radius-avatar     .arch-avatar、.dot 的圆角   :root 默认 50%（这两个写在共用的 .arch-avatar / .dot 规则里，默认主题也读）
//   --radius-meter      .usage-bar、.budget-meter 的圆角  不设 = 各自半高（6px / 3px，写在那两条规则的 var() 兜底里）
//   没收进接口、仍留在各主题段里的（形状不一样或收了会改样子）：.pop 的圆角、.toast 的色条、::selection 底色、下拉面板 / 接口页当前项的底色、
//     标题字重、小标签的大写、页签当前项的粗细 / 内阴影画法。
//   装饰图（第二批，2026-12-16；右侧面板 / 抽屉角落那一小幅。原来 Princesse --pr-deco-* / data-pr-deco-fit、mi vida --mv-print-* / data-mv-print-fit / -pos、
//     bubble gum --gum-deco-* / data-gum-deco-fit / -raw 三套名字，现在一套）：
//     <html> 上，由 src/ui/theme.js pickThemeDecos 写（名字是 src/themes.js 的 DECO_* 常量；page-guard.js 把它们算作"我们自己的"）：
//       --deco-pick       行内变量 url("themes/…")：从【当前主题】decoPick.images 里按深浅抽中的那张。只放当前主题的值——换主题（applyTheme / 直接改 data-theme）时跟着换，
//                         同一主题 + 深浅抽过的记住，切回来不重抽；当前主题没有 decoPick / 当前深浅没图 = 下面四样全去掉
//       data-deco-fit     'corner' | 'width'：有它才画（共用规则的条件）
//       data-deco-pos     'left' | 'right'：抽中的图写了 pos 才有（样式只认 right = 贴右下）；现在只有 mi vida 的图写了
//       data-deco-raw     '1'：抽中的图 raw 为 true 才有（按原图显示，不当 mask）；现在只有 bubble gum 的小猫
//     主题设的（:root[data-theme="x"]，深浅 / 窄屏在自己段的媒体查询里再设一遍）：
//       --deco-image      要画的图             不设 = --deco-pick（Princesse 浅色固定山茶花；Princesse 深色 / bubble gum 写成 var(--deco-pick, 兜底图)）
//       --deco-fill       mask 底下的颜色      不设 = 元素上的 --text（可以是渐变：Princesse 深色、bubble gum）
//       --deco-opacity    浓淡                 不设 = .15
//       --deco-w / --deco-h        宽 / 高     不设 = 200px / 同宽
//       --deco-left / --deco-bottom  离左 / 底边  不设 = 16px / 12px（可以是负数：Princesse 浅色的花被裁掉一点）
//       --deco-right      pos=right 时离右边   不设 = 同 --deco-left
//     共用规则（style.css「主题」段开头，都以 :root[data-theme][data-deco-fit] 开头）：#inspector 的 isolation / overflow:hidden / 宽屏 position:relative；
//       #inspector::after 的 corner 画法（(1,3,1)）；[data-deco-fit="corner"][data-deco-pos="right"] 贴右下；[data-deco-raw] 改成 background 画原图。
//     留在主题段里的（形状各不相同）：width 摆法（宽高比是那张图的：Princesse 907/1200 只在深色、mi vida 600/112）；raw 图的大小 / 浓淡（bubble gum --gum-cat-*）；
//       手机壁纸 / 聊天背景里用同一张图的画法（phone.css：Princesse 读 --deco-image / --deco-fill，mi vida 读 --deco-pick + 自己的 --mv-print-ink / --mv-print-w）。
//     （2026-12-16 晚起，上面说的"主题段""phone.css 的主题段"都搬进了各自的 themes/<id>/theme.css，见下一节；共用规则仍在 style.css「主题」段开头。）

// ═══ 补记：主题文件（2026-12-16；收拢主题第三步：四套非默认主题从 style.css / phone.css 里搬出来，各成一个文件）═══
//   一套主题 = src/themes.js 里的一项登记（id、name、desk、decoPick）+ 样式文件 themes/<id>/theme.css + 同目录里它用到的图。默认主题没有文件（就是 :root 的值）。
//   样式文件（以后「导入 / 导出主题」读写的就是这种文件）：
//     · 选择器一律以 :root[data-theme="<id>"] 开头；要故意压低优先级的（"排在共用 .mes 规则之后、又让卡的美化压得过"那几条）把它整个包进 :where(…)。
//       不写裸的 [data-theme=…]（Settings 样式页的主题行自己也带 data-theme 属性）。深浅色写在 @media (prefers-color-scheme: dark) 里。
//     · @keyframes / @property 用这套主题自己的前缀（se- / gum-），它们是全局的，不能和别的主题、共用样式重名。
//     · url() 相对样式文件写（同目录的图直接写文件名）。例外（实测 Chromium）：写进自定义属性里的相对 url()，按"用到这个变量的那条声明所在的表"的地址解析，
//       不是按声明变量的那张表——所以给 style.css 共用规则用的接口变量（--deco-image）里写相对页面的 themes/<id>/…；只在本文件里用的变量才相对本文件；
//       两头都用的就分成两个变量（Princesse 的山茶花：--deco-image 给面板、--pr-wall-image 给手机）。程序写的 --deco-pick 是绝对地址，在哪都对。
//       导入的主题以后要是用 data: 地址的图就没有这个问题。
//     · 节的顺序：一、RP 页面（原 style.css「主题」段的那套）；二、聊天里的楼（原 style.css 末尾那几条 :where 包着的 .mes 规则）；三、手机（原 phone.css 各段）。
//       节内节间的先后和原来在两个大文件里的先后一样（同优先级时后写的赢，这层关系没变）。
//   加载顺序：<link id="theme-sheet" href="themes/<id>/theme.css"> 排在 style.css、phone.css 之后、#custom-style 和脚本后加的样式之前。
//     主题规则绝大多数带 :root[data-theme] 前缀、优先级本来就比共用规则高；原来夹在 style.css 中间时"同优先级、靠排在前面输给后面共用规则"的那几条，
//     搬过来以后会反过来赢——逐条找出来，在主题文件里用 :where(:not(…)) 让开（不加优先级），和搬之前一个像素不差：
//       Princesse button:disabled / button:focus-visible 让给 phone.css 的长按菜单项（.ph-chat-menu button.ph-chat-menu-item:disabled / :focus-visible）；
//       Princesse :where(.card…) 的左边框色让给 .card.cmp-same / .cmp-diff；Princesse / señorita / bubble gum 的 .ph-app-title 字号让给 Ideas 的标题（2026-12-22 Ideas 删掉后这三处改回直接写）；
//       señorita 输入框聚焦的边框色让给 .model-picker.bad input[type="text"]。
//     以后新加主题规则要记得：主题文件排在最后，同优先级的共用规则会输给它。
//     共用样式表里原来唯一点名主题的"反向"规则（phone.css 成组气泡的小圆角 :root:not([data-theme=…Princesse…])）改成 :root:root（优先级不变）：
//     Princesse 的 --radius-message 是 0，气泡圆角本来就是 4px，例外从来没起作用。现在 style.css / phone.css 里不再点名任何主题 id。
//   谁挂 / 换 / 摘：
//     · 打开页面：index.html <head> 两段内联脚本——样式表之前读 localStorage['smalltalk.theme'] 设 data-theme（只认 [A-Za-z0-9_-]{1,32}，'default' 不设）；
//       phone.css 之后对 data-theme 再查一次格式（[a-z0-9_-]{1,32}）并 document.write 出 <link id="theme-sheet">（解析器插入 → 阻塞首次绘制，首屏不闪）。
//       不查清单；文件 404 时页面照常（相当于没挂）。
//     · 启动校验：src/ui/theme.js initTheme——id 不在清单里 → 去掉 data-theme、摘掉 link；文件没取到 → 再取一次，还不行就先用默认的样子（不提示、不改存着的选择）。
//     · 运行中切换：theme.js applyTheme(id) → Promise<boolean>。新建一个不带 id 的 <link>（h() 建，page-guard.js 认得是自己的）插在旧的后面，等 load，
//       同一个任务里：设 data-theme、抽装饰图、摘旧 link、新 link 改名 theme-sheet。失败 → toast、不切、不记；连续快速切换以最后一次为准（序号）。
//       切到默认 / 样式文件已经挂好时同步完成。chooseTheme 等它成功了才写 localStorage。themeSettled() 给测试等"真的换好了"。
//     · 属性被别处直接改了（测试、直通脚本撤销后复原）：theme.js 的 MutationObserver 让样式文件跟上属性（这条路会有一小会儿属性先变、文件后到）。
//   同一时间文档里最多一个 #theme-sheet（正在加载的那个不带 id）。
//   Clippings 原貌（src/ui/clip-look.js）：shadow 里挂 style.css 改写版 → 当前主题文件改写版（用 baseURL = 文件地址建，url() 照样对）→ 收尾那几条，先后同主文档。
//   打包 / 离线缓存：themes/ 整个目录在 scripts/pack-common.mjs PAGE_DIRS 里，.css 一起进网页版、压缩包和 sw.js 的清单；离线切主题照样能取到。

// ═══ 补记：样式的三层（2026-12-17；style.css 开头的层序声明、各样式文件首尾的 @layer 包裹、各文件末尾「层外」一节）═══
//   规矩：默认 < 主题 < 卡 / 全局美化。由 CSS 层（cascade layers）保证，不靠选择器优先级：
//     · 默认 = style.css、phone.css：整个文件包在 @layer juttu-base { … } 里（文件首尾各一行，中间不缩进）。
//     · 主题 = themes/<id>/theme.css：整个文件包在 @layer juttu-theme { … } 里。<link> 本身没法指定层，所以写在文件里；以后「导入主题」由导入程序检查 / 替它包上。
//     · 卡 / 全局美化 = #custom-style、消息里的 <style>（render.js 作用域化后，原样不进层；卡自己写的 @layer 原样保留）、放行的卡脚本往页面里加的 <style>
//       （说明书卡星星的 #stx-sky 等）：不进层。
//     层序写在 style.css 第一条：@layer juttu-base, juttu-theme;（层的先后按名字第一次出现的顺序；style.css 是页面上第一张表，所以由它定。
//     放在 style.css 里而不是 index.html 的一段 <style> 里，是因为 Clippings 原貌只抄 style.css 进 Shadow DOM，这样 shadow 里也有同样的层序）。
//   为什么这样就对了（层的规则，普通声明）：不同层之间不比优先级、不比先后，排在后面的层整个压过前面的层；不在任何层里的声明压过所有层；同一层里照旧先比优先级再比先后。
//     所以主题里一条 (0,1,0) 的规则也压得过 phone.css 里 #phone button… 这种 (1,1,1) 的；卡写一句 button { color } 也压得过主题里 :not(#gm-x) 抬过的规则。
//   !important 是反过来的：层里的 !important 压过层外的 !important，而且越靠前的层越强（juttu-base 的 !important 会压过 juttu-theme 的、两者都压过卡的）。
//     为了不让"全局美化压得住的东西"因为分层变少，带 !important 的声明一律【不进层】：写在各文件末尾「层外」一节（和普通声明混在一条规则里的拆成两条，原处留一句注释）。
//     这样 !important 之间（我们的、主题的、卡的）照旧先比优先级、再比先后（文件顺序 style.css → phone.css → 主题文件 → 卡），和分层之前一模一样；!important 照旧压过一切普通声明。
//     唯一故意留在层里的 !important：style.css「聊天里的字一律能选」（@layer smalltalk-text-select，现在嵌在 juttu-base 里，全名 juttu-base.smalltalk-text-select）——
//     它就是要借"层里的 !important 更强"压过卡的禁选，卡写在层外的、写在卡自己 @layer 里的 !important 都压得过（卡的层排在 juttu-base 后面）。
//     前端卡 iframe 里同一条由 frame-stub.js 用 adoptedStyleSheets 加，那份文档里只有它一个层，不受影响。
//   两处故意写进主题层的默认规则（phone.css 里用 } @layer juttu-theme { … } @layer juttu-base { 开个口子）：壁纸（用户自己选的锁屏 / 桌面图要盖住主题画的壁纸）、
//     成组气泡相接处的小圆角（:root:root 那四条）。它们原来就是靠优先级压过主题的；放进 juttu-theme 后和主题规则之间照旧比优先级（phone.css 排在主题文件前面），
//     默认层里没有比它们更具体的普通声明，所以哪边都和分层之前一样。
//   进层带来的、有意的变化（这就是要的"全局美化 > 主题 > 默认"）：
//     · 卡 / 全局美化的普通声明现在压过我们所有的普通声明，不管优先级（以前卡写 button { } 压不过 #phone button…、压不过主题里抬过优先级的规则）。
//       消息里的 <style> 作用域是 .mes_text 里面，所以这条只影响楼层内容；#custom-style 和放行的卡脚本是整页的。
//     · 卡自己写的 @layer（Tailwind 之类）以前排在我们所有样式之下，现在它的层排在 juttu-base、juttu-theme 之后，同样压过我们（普通声明）。
//     · !important 不变（见上）。
//   分层时为了"样子一个像素不变"做的处理（2026-12-17；清单在 D:\tmp\st-theme-shots\layer-step\ 的报告文件里）：
//     · 原来"默认规则更具体、所以默认赢"的地方，进层后会翻成主题赢。逐条用 :where(:not(那条默认规则的选择器)) 让开（只让开那几个属性，其余属性拆出来照旧），
//       让开是精确的：被让开的元素上，那条默认规则本来就压着这条主题规则。主要是三类：手机里被 phone.css 抹成没样子的按钮 #phone button:not(.ph-settings *, .btn, .linkbtn)、
//       顶栏手机图标 #top-bar #phone-toggle、几处手机里自己画了聚焦 / 禁用样子的输入框和按钮。
//     · 原来从没生效过的主题声明（主题里写了、但一直被 style.css「主题」段开头的共用规则压着的 .brand / 表头字距、表头大小写）直接删掉——不删会反过来生效。
//   以后写样式时：
//     · 默认样式写进 style.css / phone.css 的层块里，主题样式写进主题文件的层块里；不用再为"压过默认"抬优先级（:not(#x)、:root:root、重复类名都不需要了）。
//     · 主题规则会压过默认规则——哪怕默认那条更具体。主题里宽泛的规则（button、input、:focus-visible、.card……）碰到默认里专门给某处写的样子时，
//       要么写窄，要么用 :where(:not(那处)) 让开（不加优先级）。
//     · 真要 !important 的，写在文件末尾「层外」一节，不写在层块里。
//     · 想让一条默认规则压过主题（像用户自己选的壁纸），放进 juttu-theme（和主题比优先级），不要用 !important。
//     · @keyframes / @property 放在层里没关系（名字照旧是全局的，同名时排在后面的层赢）；主题仍用自己的前缀，别和别人重名。
//   谁读这些表、要跟着认层的：
//     · src/ui/clip-look.js：把 style.css、主题文件逐条改写后挂进 Shadow DOM，@layer 块（CSSLayerBlockRule）和层序声明（CSSLayerStatementRule）原样带上；
//       它自己的两段（开头的 .lk-root { all: initial }、收尾那几条）也写进 juttu-base，所以 shadow 里是同样的三层、同样的先后。
//     · render.js 给消息里的 <style> 加作用域：产物不进层（卡自己写了 @layer 的原样保留）。
//     · page-guard.js / theme.js / topbar-tint.js / theme-link.js 只认节点、换 <link>、读计算样式，不看层，不用改。打包（scripts/pack-*.mjs、bundle-web.mjs）不处理 CSS，原样复制。
//     · 测试 browser-tests/layer-ui.mjs（结构 + 正面测：主题压默认、卡压主题、!important 的几种组合、聊天文字可选）。
//   主题文件的格式因此多两条：整个文件包在 @layer juttu-theme { } 里；!important 写在层外。

// ═══ 补记：卡设页可写的字段（2026-12-16；界面 ui/tab-cardinfo.js，纯逻辑 src/card-writer.js cardMetaOf / applyCardMeta / depthPromptOf / applyDepthPrompt）═══
//   右侧面板「卡设」页是当前卡的编辑处：点「编辑」→ 输入框 →「保存」才写（不是边打字边存）。写的都是卡内容（Card + card.raw），
//   跟着卡记录进存储 / 备份 / 导出，【不是新的数据类、没有新存储键】（data-inventory.js 不用登记）。
//   原来就能写的（写法不变，两处共用）：名字 / 描述（ui/card-writer.js writeCardText）、性格 / 场景 / 对话示例 / system_prompt /
//     post_history_instructions（ui/prompt-edit.js writeCardField）、开场白列表（ui/card-writer.js saveGreetingText / greetingOp / useGreetingSlot）、头像（卡记录的 avatar）。
//   新可写的五个值——Card 上只有 creatorNotes 有解析字段，其余三个 Card 上【没有键】（不加，免得改变所有卡记录的形状），只读写 raw：
//     creator             raw.data.creator（顶层有 creator 的一并改；没有 data 的 raw 只写顶层 raw.creator）
//     character_version   raw.data.character_version（同上）
//     tags                raw.data.tags = 字符串数组（输入框里半角 / 全角逗号分隔，去空白、丢空项）；顶层有 tags 的一并改成同样的数组；没有 data 只写顶层。
//                         读：data.tags ?? 顶层 tags，顶层可能是逗号分隔的字符串（V1），只取字符串项
//     creator_notes       Card.creatorNotes + raw.data.creator_notes（顶层旧名 creatorcomment 存在的一并改；没有 data 只写顶层 creatorcomment）
//     深度提示的 depth / role   Card.depthPrompt = {prompt, depth, role}（正文为空也保留这个对象，同「拼装」页改正文）+ raw.data.extensions.depth_prompt（原有键保留）。
//                         depth 只收非负整数；role 只收 system / user / assistant。Card.depthPrompt 为 null（正文空）时界面显示的深度 / 角色取 raw 里的，再没有就是 4 / system。
//   值和现在一样就不写（不往 raw 里添原来没有的键）；清空 = 写空串 / 空数组（键留着，同写卡页 / 拼装页清空字段的做法）。名字不能为空。
//   导出（card-export.js exportCardJson 以 raw 为底）自然带着这些改动；前端卡 / 脚本读 raw（getCharData）也看得到。
//   已知没管：V1 卡（raw 没有 data）只改深度 / 角色、没改正文时，导出不带（V1 没地方放、导出时只有改了正文才升级成 V2）；raw 不是对象的卡 creator / 版本 / 标签存不下。

// ═══ 补记：群聊匿名（2026-12-17；纯逻辑 src/phone-anon.js，写入 ui/phone/phone-store.js startAnon / endAnon / updateSession 里的 stampAnon，
//     拼提示 phone-prompt.js + ui/phone/phone-gen.js，界面 chat-room.js「群聊匿名」一节，样式 phone.css「代号头像」「揭晓卡片」；只在群里）═══
//   界面名（2026-12-17 用户定的）：给用户看的名字一律是常量 phone-anon.js ANON_NAME = 'Juttu Us'（格子、「结束 Juttu Us」、通知条「Juttu Us 已开启 / 已结束」、揭晓卡片标题、弹框标题）；
//     发给模型的匿名规则和历史里那几行仍写「匿名」，内部标识 / 存储字段 / data-fk 不变。下面写「匿名」的界面文字以这一条为准。
//   玩法（用户定的）：群聊「+」面板一格「匿名」（data-fk chat-anon，只在群里出现，开着时字换成「结束匿名」，data-on="1"）。
//     开启：给群里每个人【包括用户】随机抽一个代号（词 + emoji，词表 phone-anon.js ANON_WORDS，60 个），每次开启重新抽，同一轮不重复、避开成员的名字；
//       落一条通知条「匿名已开启」；不发请求。卡删了的群（只能看）没有这一格。
//     结束：页内弹框 chat-anon-end（anon-end-reveal 揭晓 / anon-end-hide 不揭晓 / anon-end-cancel 取消）→ 揭晓 = 一张谁是谁的卡片（anon-reveal / anon-reveal-item），
//       不揭晓 = 一条「匿名已结束」；然后删掉会话上的对照表。
//   存储（都是可选字段，默认不写，跟着会话进备份 / 镜像；恢复时卡 id 用 maps.cards 换算，phone-backup.js mapGroup / 消息那段）：
//     PhoneSession.group.anon? = {at: 开启时刻（毫秒）, map: {'me' | 卡 id: 代号}}：只在匿名开着时存在。读入清洗 phone-anon.js normalizeAnonRound（phone-group.js normalizeGroup 调）：
//       坏了 = 当没开；代号过 cleanAnonCode（1–12 个字，压成一行），同一个代号只留第一个，最多 37 项。成员走了也留着它的项（被拉回来用回同一个代号、揭晓时也列它）。
//     PhoneMessage.anon?: string（user / assistant）= 发的时候说话人的代号。
//     PhoneMessage.anonNames?: {'me' | 卡 id: 代号}（system + pat，拍一拍通知）= 两端当时的代号；这条的 content 也写成代号拼的（列表预览用它）。
//     PhoneMessage.anonEvent?: 'on' | 'off'（system）= 匿名开启 / 结束那两条；'off' 的可另带 anonReveal?: {code, name, me?: true}[]（揭晓那一刻的名字快照，用户那项 me: true）。
//     PhoneQuote.anon?: string = 被引用那条的代号快照（引用条上的名字显示它）。favoriteItems 的项多一个 anon。
//     读入清洗都在 phone-data.js normalizeMessages：形状不对 = 丢掉这个字段、消息本身留着。
//   盖代号：phone-store.js updateSession 每次写会话前调 stampAnon(改之前, 改之后)：这个群开着匿名时，① 现在的成员里还没代号的（匿名期间进群的）补抽一个没用过的；
//     ② 这一次新写进来的消息（改之前没有的 id）盖上代号（user → map.me，assistant → map[from]，拍一拍 → 两端）。所有写会话的路都经过 updateSession，所以发消息、回复、
//     重新生成、自动请求、拍一拍、转发进来的、加人，一处不漏。没开匿名 = 原对象，存储形状不变。已经有代号的不动；匿名结束后再写进来的照旧没有代号。
//   显示（chat-room.js / chat-find.js / me-favorites.js / 顶部通知）：消息上有 anon = 名字和头像只用代号（自己的也是，气泡仍在右边）；没有 = 照旧。
//     代号头像 = chat-ui.js anonAvatarEl：由代号算出的底色（anonColor，--anon-bg）+ 居中 emoji，词表里没有 emoji 的画首字；圆角走 .ph-chat-av 那一处统一规则。
//     生成中的气泡按会话上的对照表画代号头像。转账 / 外卖详情、拍一拍通知条、引用条、转发快照里的名字处一律写代号。不禁用转账 / 外卖 / 拍一拍。
//     群成员页、群设定、通知条里的入群 / 出群仍是真名（那是用户自己的操作）。
//   发给模型（仍是一次请求演全群）：
//     · 匿名规则 anonRule（phone-anon.js）：只在这个群开着匿名时由 phone-gen.js phonePromptFor 放进 args.anonRule，buildPhonePrompt 拼在固定规则最后（quoteRule 之后）；平时 / 自动请求一致。
//       内容：这一轮的代号（现在的成员 + 用户；匿名期间走了的人不列）、「你扮演的成员各自的代号：真名 = 代号」、用户的代号只说「群里没有人知道是谁」、别人可以猜某个代号是谁、互相试探，但任何人不许自报 / 承认 / 否认身份（2026-12-17 用户定的，原来是「不许猜、不许点破」）、每行用代号开头、标记里的名字也用代号。
//     · 历史：有 anon 的消息写成「代号：内容」（用户的也标代号——平时用户的行不标名字）；匿名期间的拍一拍两端写代号；开启 / 结束那两条变成「[群通知] 匿名开始了…」「[群通知] 匿名结束了（，揭晓身份：…）」，
//       揭晓里用户那项用提示里「我」的名字。成员私聊里并进来的群消息（phone-group.js groupEvents）同样只写代号（它自己的仍是「我」）。
//     · 回复：splitReply 的 members 前面多现成员的代号（和「emoji + 代号」）；userName 传 [真名, 用户代号…]，模型替用户说的行丢掉；[踢出:…] 这类标记里写代号也认（idOf 多代号 → 卡 id）。认不出的行照旧归当前说话人。
//     · 没开过匿名的会话：请求和改动前逐字节一样（anonRule 不给、消息上没有 anon、没有 anonEvent 行）。
//   已知没管：请求发出时开着匿名、回复写回时已经结束（或反过来）的那一批，按写回那一刻算（没盖 / 盖了代号）；匿名期间的入群 / 出群通知条仍写真名；
//     模型偶尔写真名开头时按真名认（照样归到那个成员，显示仍是代号）。

// ───────────────────────────── 补记：主题文件（导出 / 导入，2026-12-17） ─────────────────────────────
// 纯逻辑 src/theme-pack.js；界面 src/ui/theme-pack-ui.js（2026-12-21 起：样式页「⋯」菜单的「导出」「删除」、「新增样式」窗口的「导入文件」，入口变化见下面「补记：只有默认是自带的」末尾）；挂样式 / 登记 / 首绘缓存 / 样式页画法 src/ui/theme.js。
//
// 主题文件（.juttu-theme.json，一个主题一个文件；不带任何脚本，别的字段一律忽略）：
//   { format: 'smalltalk-theme', version: 1, exportedAt?: ISO,
//     id: string,                 // 文件里的 id（自带主题导出 = 它的 id；导入过的主题导出 = 记录 id 去掉 u-）。样式里的选择器前缀 :root[data-theme="<id>"] 用的就是它
//     name: string,               // ≤ 40 字，压成一行
//     desk?: 'joined' | 'panels', // 同 ThemeInfo.desk（'plain' 不写）
//     decoPick?: { images: [{ src: 'img:<名字>', fit: 'corner' | 'width', mode?: 'light' | 'dark', pos?: 'left' | 'right', raw?: true }] },   // 同 ThemeInfo.decoPick，图换成表里的名字
//     css: string,                // 进 @layer juttu-theme 的部分（不带 @layer 外壳）
//     cssOuter?: string,          // 层外的部分（带 !important 的声明；见「补记：样式的三层」——进了层的 !important 会压过卡的 !important）
//     images: { [名字]: 'data:<image/png|jpeg|gif|webp|avif|svg+xml 或 font/woff2|woff|ttf|otf>;base64,…' },
//     preview?: { light?: 'data:image/<png|jpeg|gif|webp|avif>;base64,…', dark?: 同 } }   // 2026-12-17 补：样式页列表的预览图（version 仍是 1；没有 = 画首字）
//   preview：自带主题导出时带 themes/previews/<id>-light.webp / -dark.webp；导入的主题导出时原样带上。不合格的那张静默丢掉（不拒收整个文件），
//     计入整个文件 20 MB 的上限。只用来画列表（转成 blob: 地址，缺一张用另一张），不进挂到页面上的样式、不进首绘缓存 smalltalk.themeCache。
//   导入时（只在从文件 / zip 导入，存进 IndexedDB 之前；读档和从备份恢复不做）把 css 里带 !important 的声明挪到 cssOuter 末尾（hoistImportant）：
//     原规则删掉这些声明（删空了整条不留），层外补「同一个选择器 { 这些声明 }」，外面的 @media / @supports / @container / @scope / @starting-style 原样套上；
//     @keyframes / @font-face / @layer 等别的 @ 块、CSS 嵌套（规则里有 { }）的那条规则不动；没有 !important = 两段原样。
//     线性扫描，条件块最多 16 层、总步数上限 4000 万；超了 / 挪完层外超过 300 万字 = 整份原样不挪，导入提示里说一句。
//   zip：几套主题打成的包（选择模式导出几套时出的就是它；条目 = 各自的 .juttu-theme.json，文件名撞了加 (2)）。「导入主题」选到 zip（开头 PK 或扩展名 .zip）时
//     包里每个 .juttu-theme.json 逐个走单文件流程；别的条目跳过；条目超过 64 个或主题文件解压总量超过 64 MB 整包拒收（theme-pack-ui.js ZIP_LIMITS）。
//   样式里引用图写 url("img:<名字>")；名字只用 [A-Za-z0-9_.-]，≤ 80 字。没被样式和装饰图用到的图导入时丢掉。
//   上限（theme-pack.js LIMITS）：整个文件 20 MB；css、cssOuter 各 300 万字；图 64 张；装饰图 32 项。超了整个拒绝并说原因。
//   自带主题导出：取 themes/<id>/theme.css，顶层 @layer juttu-theme { … } 里面 = css、其余（开头说明注释 + 层外一节）= cssOuter；
//     样式里和 decoPick 里的本站图读进来内嵌（"themes/" 开头的按页面地址解析，其余按样式文件地址解析——同主题文件开头写的规矩）。
//
// 清洗（导入时、读档时、从备份恢复时都过一遍；cleanThemeData）：
//   · @import 整条去掉；url() 只留 data:、#片段、表里有的 img:<名字>，其余（外链、相对路径）换成 none；image-set() / src() 里直接写的字符串地址同样处理（换成 "data:,"）。
//     判断前先按 CSS 规则解转义。数字 / #名字的切法和浏览器一致（"1.url(" 是 url 函数）。
//     样式里（两段合起来）用了 image-set() / -webkit-image-set() / src() 时，任何位置像外部地址的字符串（含 ://、// 开头、「协议:」开头，data: 除外）都清成 ""——
//     这几个函数能吃 var()，地址可以先放进变量或 var() 的兜底值里。
//   · 注释、引号必须闭合，{ } ( ) [ ] 必须配对：挂页面时外面要套 @layer juttu-theme { … }，多一个 } 或少一个 ) 会让后面的规则跑出层。不合格 = 整个文件拒绝。
//   · 导入的文字只当样式：挂页面用 <style>.textContent，Clippings 原貌用 CSSStyleSheet.replaceSync；从不执行、不拼 HTML。
//
// 存储：IndexedDB 键 theme:<id>，值 ThemeRecord（data-inventory.js STORE_KEYS.theme，内容类）：
//   { v: 1, id: 'u-…', name, desk?, decoPick?, css, cssOuter?, images, preview?, importedAt: ISO }
//   id = 'u-' + 文件 id 清洗（小写、只留 [a-z0-9_-]、≤ 28 字，空 = theme）；自带主题的 id 不许以 u- 开头（所以永远撞不上；index.html 也靠这个前缀认"导入的"）。
//   样式里的前缀在导入时从文件 id 改成新 id（rewriteThemeId：只改值正好是旧 id 的 [data-theme=…]）。同 id 已有：名字也相同 → 页内弹框（fk st-confirm）：覆盖（st-ok）/ 另存一套（st-no，u-…-2）/ 取消；
//   名字不同 → 不问，直接另存一套（中文名的 id 都清洗成 u-theme，默认覆盖容易盖掉另一套）。
//   导入文件时的 id 检查（theme-pack.js themeIdMismatch，只在 theme-pack-ui.js importText 里查；读档 / 备份恢复 / 获取更多主题不查）：文件没有 id，或 css / cssOuter 里没有任何一处 [data-theme=<这个 id>]（单双引号、无引号都算）= 拒收，红字「没有导入：文件里的 id 和样式里 data-theme 写的不一样（文件 id：…；样式里的 data-theme：…）」。以前这种文件会"导入成功"但选择器没被改写、换上后什么都不变。
//   读档容错 normalizeThemeRecord：形状不对 / id 不是 u- 开头 = 当没有。没导入过主题的人没有这种键，存储形状不变。
//   整体备份：顶层 themes: ThemeRecord[]（没有就没有这个字段）；恢复 planThemeImport 按 id 取并集（本机已有的 id 跳过、本机那套不改），和别的新记录同一个事务。
//   镜像：主题/<主题名>.json（整条记录）。
//
// 运行时：
//   · 登记：src/themes.js 的导入主题登记（allThemes / findTheme / themeOrDefault / themeDesk 都算进去），信息 = {id, name, imported: true, desk?, decoPick?, decoData（装饰图的 data URL）, swatch（预览色）}；
//     启动时 theme.js reloadImportedThemes 读所有 theme:* 登记，导入 / 删除 / 恢复备份后再读。
//   · 挂样式：<style id="theme-sheet" data-theme-id="u-…">，位置同自带主题的 <link>（phone.css 之后、#custom-style 之前），内容 = resolveThemeText：
//     "@layer juttu-theme {\n" + css + "\n}\n" + cssOuter，img:<名字> 换成 data URL。同一时间文档里最多一个 #theme-sheet（<link> 或 <style>）。
//   · 装饰图：挑中的那张转成 blob: 地址写进 <html> 的 --deco-pick（不把几百 KB 的 data URL 写进行内样式）。
//   · 当前选择仍是 localStorage smalltalk.theme（可以是 u-…）；存储里没有那套了（被删 / 换浏览器）→ 回默认主题并把选择改回默认（读出错时只回默认的样子、不改选择）。
//   · 首绘缓存 localStorage smalltalk.themeCache = JSON {id, name, desk?, css, lite?}：当前主题是导入的时写（选它时、启动核对后），别的时候删。index.html 内联脚本在画第一帧前
//     按 id 对得上就建 <style id="theme-sheet" data-theme-id data-theme-lite?>；theme.js 模块求值时按 name / desk 临时登记（桌面在 initTheme 之前就画了，要先答对 themeDesk）；
//     整段 > 50 万字存精简版（lite：长的 data URL 换成 1×1 透明 GIF），启动后 theme.js 换成完整的。
//   · Clippings 原貌：clip-look.js lookThemeSheet 认 <style>（没有 href，缓存按元素），同样逐条改写进 shadow。
//   · 列表预览：导入的用记录里的 preview；没有（旧文件）才画 swatch（样式里第一次出现的 --bg / --panel / --accent / --text 的直接颜色值）+ 名字首字。
//   · 样式页（2026-12-17 第二版）：锁屏 / 桌面两段在上 → 分隔行「导入主题」「选择」→ 主题网格（预览 + 正下方名字，点一格切换）。
//     选择模式（只在内存，进页面复位）：点格子勾选（默认主题不能勾），批量条 select-bar.js；导出一套 = .juttu-theme.json、几套 = zip（Juttu主题-YYYYMMDD.zip）；
//     删除一次确认整批：自带的藏起来（smalltalk.themeHidden，界面上不再有恢复入口）、导入的真删；里面有当前主题先回默认。
//     （2026-12-17 第三版改了：自带的只有默认，删除一律真删，见下一节）

// ───────────────────────────── 补记：主题试穿（2026-12-21；界面 src/ui/theme-tryon.js，纯函数 src/theme-tryon-format.js，挂样式 src/ui/theme.js 试穿一节） ─────────────────────────────
// 【2026-12-21 第二版，用户改版：悬浮框改成「新增样式」窗口；下面一段是现行规矩】【不是新的用户数据，什么都不存】。
//   · 入口：样式页主题网格最后一格「自定义」（theme-new）= 空白窗口；已有主题「⋯」（theme-menu:<id>）→「编辑」（theme-edit，默认主题没有）= 代码框里是那套的文件（theme-pack-ui.js buildThemeFile，
//     和导出同一份），保存 = 覆盖那一套（id 不变、不问）。窗口开着（含药丸）时再点「自定义」/「编辑」：不开第二个，展开现有的 + toast「先保存或放弃当前这个」。
//   · 窗口（theme-try）：挂在 <body> 上的全屏 .pop（四边 12px，≤ 600px 宽整屏），z-index 23。标题「新增样式」/「编辑样式：<名字>」，右边只有「预览」（theme-new-preview）=
//     收成右上角药丸（theme-try-pill），点药丸回来。展开时是后退键的一层（nav-history.js pushLayer），后退 = 收成药丸（内容不丢）；Esc 不做事。窗口本身没有拖动 / 放大。
//     【同日第五次改】药丸能拖（鼠标 / 触屏，指针捕获，夹在视口里；移动 < PILL_DRAG_PX 6px 算点击 = 回到窗口，超过算拖动、松手不触发点击；pointercancel / 失去捕获 / 页面藏起来都收尾）。
//     松手时离视口左 / 右 / 上 / 下边 ≤ PILL_DOCK_PX 24px 就紧贴那条边（同时靠近两条取更近的），记 data-dock="left|right|top|bottom"；不靠边没有 data-dock。
//     第一次收起 = 右上角、贴右边。位置只在内存（这次窗口存活期间，收起 / 展开之间保持）；视口变了贴边的仍贴着那条边、沿边方向夹回视口。
//     贴边的样子纯静态（phone.css，没有动画 / 过渡 / 滤镜）：贴边那一侧平的（两个圆角 0、没有那条边框、没有阴影），和屏幕边相接的两个角各一个内凹小圆弧
//     （::before / ::after + radial-gradient，颜色用药丸自己的 --pill-bg = --control-bg、--pill-line = --control-line）。拖动中不显示贴边样子，松手才判定。
//   · 上半：聊天记录（theme-new-chat，纯文本气泡：用户右、AI 左、系统小字居中；只在内存）+ 输入栏：「添加格式文件」（theme-new-attach，aria-pressed；附带时显示「格式文件 ×」）、
//     输入框（theme-try-ask，多行，回车换行）、「生成」（theme-try-gen / 生成中「停止」theme-try-stop）。
//   · 下半：代码（theme-try-text）+ 校验状态（theme-try-status：导入时同一句原因 / 「正在预览「名字」」），标题行「导入文件」（theme-new-file，隐藏的 input theme-new-file-input）：
//     单个 .json = 放进代码框并预览（不落盘）；zip = theme-pack-ui.js importThemeFile 直接导入（toast 结果）。
//   · 最下一行：左「放弃」（theme-try-discard），右「保存」（theme-try-save）；不能保存时中间写原因（theme-try-why）。
//   · 「生成」的请求（llm.js complete 只收一问一答，多轮拼进 prompt；theme-tryon-format.js buildTryOnRequest）：
//     system = 附带了格式文件 ? themes/theme-ai-prompt.md 全文 : SHORT_SYSTEM 一句话（新窗口默认附带，这次窗口里有效）；Claude Code 附带时格式文件挪进 prompt 开头【格式文件】。
//     prompt =【之前的对话】（用户的话和 AI 的聊天文字，trimHistory：最近 12 轮、总 2 万字、单条 4000 字；AI 历史回复里的旧代码不带）→【当前的主题文件】（代码框里的 JSON，```json 块；空着写"还没有"）→【这次的要求】。
//   · 回复：dropLeadingThinking → extractThemeJson 返回 {json, chat}（```json 块 / 整段 / 配对的 { … }；块外 / 括号外的文字 = chat）→ chat 进聊天区，JSON 位置放一行小字「（主题代码已更新到下面）」，
//     JSON 进代码框并预览（没通过校验也放进去、小字说明、状态行给原因）；取不出 JSON = 整段当聊天文字，代码框不动。失败 / 被拦下 / 停止 / 超时都是聊天区里一条系统小字，代码框不动。
//   · 【同日第三次改】状态行没内容时空着（不放引导句），聊天区没消息时也空着。代码区标题行「导入文件」旁「查看示例」（theme-new-examples）：公共菜单列五套
//     （theme-example:default / princesse / mivida / senorita / bubblegum，名字「默认」+ CATALOG 的名字和顺序），点一项 = 那一套的文件放进代码框并预览（不落盘）：
//     随包的 = theme-pack-ui.js buildCatalogFile(id, {strict: true})（和老用户迁移装进存储的同一份），默认 = 导出的起手文件；代码框有内容先 confirmBox「用示例替换现在的代码？」；聊天记录不清。
//     保存照导入的规矩起 id（u-<原 id>，同 id 同名问覆盖 / 另存 / 取消）。
//   · 发给模型前摘图（theme-tryon-format.js elideImages）：当前代码里 images 每个值、preview 每个值换成占位「<图片 名字，省略>」/「<预览图 light，省略>」（imagePlaceholder / parsePlaceholder），
//     其余不动（重新排成两格缩进）；摘完超过 ELIDED_MAX（12 万字）不发，聊天区一条系统小字。回复取出 JSON 后、校验和预览之前补图（restoreImages）：
//     值仍是占位的按占位里的名字（找不到按键名）补回、对不上的去掉；模型删掉的键 = 删掉；整个 images / preview 字段不见了才整份补回；模型新写的非占位值原样留（交给校验）。
//     短 system 和格式文件里都写了"占位原样照抄"。
//   · 【同日第四次改】输入栏最左是「＋」（theme-new-plus，公共菜单 import-menu.js）四项：「添加 / 移除样式格式文件」theme-plus-attach（附带着时输入框上方一个「格式文件 ×」标签 theme-new-attach，新窗口默认带着）、
//     「复制格式文件」theme-plus-copy（格式文件全文进剪贴板，clipboard 不行退回 execCommand）、「添加参考图」theme-plus-ref、「添加图片到主题」theme-plus-image。
//     参考图：png / jpeg / webp，最多 REF_MAX 3 张，每张缩到长边 ≤ REF_LONG_SIDE 1024 编码成 webp 的 data URL（控制花费）；原图 > SRC_MAX_BYTES 25 MB 或 > SRC_MAX_PIXELS 4000 万像素不收。
//       只在内存，输入框上方缩略图（theme-new-ref，每张 ×）。只能传文字的通道（phone-photo.js canSeeImages 为假：命令行类内置接口）下菜单项灰着（disabled + aria-disabled + title），
//       已经加了图再切到这种通道 → 点生成不发、聊天区说明。
//       有参考图的那次请求走 llm.js generate(messages)（和手机「看头像」describeMyAvatar 同一条路；保险箱 / 本地版服务端照常，key 不经过这里），
//       messages = theme-tryon-format.js buildTryOnMessages：[system, user: [文字块 = 和不带图时同一段 prompt, 图片块 image_url × N]]，usageLog: false；
//       没有参考图的请求照旧 complete(system, prompt)，发出去的和以前一字不差。发出去就从输入栏清掉（模型只看一次），聊天区那条用户消息下小字「（附了 N 张参考图）」；
//       之后的多轮只带文字历史。上游拒了带图的请求（phone-photo.js photoErrorHint 认得出：HTTP 400 / 413 / 415 / 422 或报错里提到图片）→ 不自动去图重发，系统小字「这个模型看不了图片（或图太大）…」，参考图放回输入栏。
//       报错文字过 scrubImageData（不出现 base64）。
//     加图片到主题：png / jpeg / webp / gif / svg；位图缩到长边 ≤ THEME_IMG_LONG_SIDE 2048 编码成 webp，gif / svg 原样；单张 ≤ THEME_IMG_MAX_CHARS 3 MB（data URL 字数），
//       张数 ≤ LIMITS.images 64、整个文件 ≤ LIMITS.fileBytes 20 MB（theme-tryon-format.js addThemeImage）。键名 imageKeyFor：文件名去扩展名清成 IMG_NAME_RE，空 / 撞名 = img1、img2…
//       写进代码框 JSON 的 images（代码框空 = 先放默认的起手文件；不是合法 JSON = 不加、toast）。代码区上方列出现有的图（theme-new-images：缩略图 + 键名 + × theme-image-del:<键>），
//       × = removeThemeImage：去掉这个键、css / cssOuter 里 url("img:这个键") 经 theme-pack.js scanCss 换成 none、decoPick 里用它的项去掉。
//       窗口里没被样式引用的图一直留着（代码框、摘图发给模型的版本里都在）；状态行提示「有 N 张图没被样式用到，保存时不会带上」，保存时按 cleanThemeData 的规矩不带。
//       加好后聊天区一条系统小字「已加入图片 键（样式里写 url('img:键') 引用）…」，并把它（位图）当一次参考图挂到输入栏（3 张上限 / 通道不能看图时挂不上就算了）。
//     格式文件第 5 节改成：images 由用户放、只引用已有的键（给了三种典型写法）、不编新键、不写图片数据、占位照抄；短 system 加了参考图和 img: 引用的两句。
//   · 下面（第一版）讲悬浮框外观、"system 永远是提示词全文、prompt 只有一问"的几条作废；预览 / 保存 / 放弃 / 不发的条件 / 切主题就结束的规矩照旧。
// （以下是第一版）「获取更多主题」弹框里提示词那一行的第三个按钮「试穿」（theme-try-open）：关弹框，开一个悬浮框（theme-try）。
//   · 悬浮框：挂在 <body> 上，fixed，z-index 23（手机壳 19 < 它 < 页内弹框 25 < toast 30）；不是弹框也不是后退键的层（不压历史、Esc 不关）。
//     标题栏拖动（指针捕获；pointerup / pointercancel / lostpointercapture / 页面藏起来 / 窗口失焦都收尾），夹在视口里；收起 = 药丸 theme-try-pill（点它展开）；
//     theme-try-max 在普通 / 大（四边留 12px）两档间切。位置、档位、文本框内容只在内存。
//   · 内容：一行 theme-try-ask +「生成」theme-try-gen（生成中换成「停止」theme-try-stop）；文本框 theme-try-text；状态行 theme-try-status；「放弃」theme-try-discard、「保存」theme-try-save（primary）；
//     不能保存时下面一行 theme-try-why 写原因（phone-store.js phoneWriteBlocked：只读 / 已停止保存 / 正在恢复备份）。
//   · 实时套用：文本框改动后 400ms → theme-pack-ui.js checkThemeText（= 导入文件那一段：parseThemeFile 解析清洗挪 !important + themeIdMismatch）→ 通过就 theme.js tryOnTheme：
//     建 <style id="theme-sheet" data-theme-id="<试穿 id>">（resolveThemeText，和导入的主题同一种挂法）、设 <html data-theme>、登记信息放进 src/themes.js 的试穿那一格（setTryOnInfo，不进 allThemes / 样式页列表，findTheme 认得）。
//     试穿 id 是 TRYON_IDS（'u--tryon-a' / 'u--tryon-b'，每次套用轮换，让靠 data-theme 变化重画的桌面装饰、装饰图、顶栏底色跟上；连着两个 - 导入时生成不出来，撞不上存着的主题）。
//     【不写】存储 theme:*、localStorage smalltalk.theme、首绘缓存 smalltalk.themeCache；刷新页面 = 回到试穿前的主题。没通过：保留上一次成功的样子，状态行红字是导入时同一句原因。
//   · 结束试穿（theme.js endTryOn）：「放弃」= 'discard'，换回试穿前的主题（它在试穿期间被删了就照常退回默认）、关悬浮框；
//     试穿期间任何"换主题"（theme.js applyTheme：样式页点一格、删当前在用的主题切回默认、「保存」后切过去）= 'switched'，以那次换的为准、悬浮框关掉。
//     导入 / 添加 / 删别的主题不打断试穿。删主题时"当前在用的"按试穿前的那套算（theme.js baseTheme）。
//   · 「保存」：theme-pack-ui.js importThemeText（= 导入文件的写入路径，同 id 同名照旧问「覆盖 / 另存一套 / 取消」）→ chooseTheme(新 id) → toast。只读标签页不可点。
//   · 「生成」：只在点了才发一次，失败 / 取不出 JSON 都不重试。走 llm.js complete（直通请求，和外置记忆压缩同一个入口：网页版 llm-direct、保险箱 llm-vault、本地版服务端，key 不经过这里）；
//     接口和模型 = RP 的聊天模型 state.chatModel；params 只有 max_tokens: TRYON_MAX_TOKENS（8192）；总时长上限 TRYON_TIMEOUT_MS（5 分钟，到点中止）。
//     system = themes/theme-ai-prompt.md 全文；prompt = 文本框空 ? 那句要求 : "这是当前的主题文件：\n<全文>\n\n请按下面的要求修改，仍然输出完整的 JSON：\n<要求>"。
//     聊天模型是 Claude Code 时（system 走命令行参数，服务端限 4000 字）提示词全文挪进 prompt 开头、system 换一句短的（theme-tryon-format.js buildTryOnRequest inlineSystem）。
//     不发（状态行说原因）：phoneWriteBlocked、保险箱这次跳过了解锁（vaultLocked）、接口列表还没读回来、model-picker.js refProblem(state.chatModel)、没写要求。RP 生成中也可以发。
//     回来：dropLeadingThinking → extractThemeJson（整段 / 代码块围栏里以 { 开头的 / 第一个 { 到配对的 }，线性扫描，回复超过 TRYON_TEXT_MAX 不找）→ 校验通过才放进文本框并套用；
//     否则原文进文本框、状态行说原因（之前的试穿保留）。停止 / 超时不动文本框。不进聊天记录、不写存储、不发酒馆事件、不报用量。

// ───────────────────────────── 补记：只有默认是自带的（2026-12-17 第三版；和上面各主题小节冲突的以这里为准） ─────────────────────────────
// 用户定的：Juttu 自带的主题只有「默认」。Princesse、mi vida、señorita、bubble gum 不再是自带主题，而是主题文件——和别人做了导入的主题完全同一种东西
//   （theme:u-<id> 记录、能导出、能真的删除，删了回默认）。
//   · src/themes.js THEMES 只剩 { id: 'default' }。四套的登记信息（id、name、desk、decoPick）挪到 src/theme-catalog.js CATALOG（"可获取的主题"），
//     样式和图照旧随包带着（themes/<id>/theme.css、themes/<id>/*、themes/previews/<id>-light|dark.webp；打包 / 离线缓存白名单不变）。
//   · 样式页分隔行：「导入主题」「获取更多主题」(fk theme-more)「选择」。「获取更多主题」= 弹框（dialog.js openShell，fk theme-catalog，格子 theme-cat:<id>，
//     按钮 theme-cat-add:<id>，关闭 theme-catalog-close）：目录里每套一格（预览图 + 名字 + 「添加」；已有 theme:u-<id> 的是灰着的「已添加」）。
//     「添加」= theme-pack-ui.js addCatalogTheme：取包里的样式、图、两张预览图（theme-pack.js packBuiltinTheme，strict：缺一张就整套不装）→ parseThemeFile →
//     saveParsedTheme（和导入文件同一条写入路径：写闸 → makeThemeRecord → store.set → adoptImportedTheme）存成 theme:u-<原 id>。不自动切换。
//     已经有 u-<id> 的不覆盖（当成功）。取不到（离线又没缓存等）→ toast 原因，什么都不写。
//   · 删除：选择模式的「删除」对所有非默认主题都是真删（确认框一句：删了要重新导入文件（或在「获取更多主题」里添加）才能再用）。默认勾不了。
//   · smalltalk.themeHidden：界面不再读写；只在迁移时读一次（藏起来的不装）。键留着不清。
//   · 【2026-12-21 第四版改了样式页，上面"分隔行三个按钮 / 「获取更多主题」弹框 / 选择模式的删除"作废】：分隔行上的按钮和选择模式都没了，主题网格依次是——
//     已有主题（点预览 = 切换；预览内侧右上角「⋯」theme-menu:<id> = 公共菜单 import-menu.js：「编辑」theme-edit /「导出」theme-export /「删除」theme-del；默认只有「导出」，
//     导出的是一个空的起手文件 id my-theme；旧 id 兼容显示那套没有菜单）→ 最后一格「自定义」theme-new（打开「新增样式」窗口，见「补记：主题试穿」）。
//     【同日再改】还没装的随包主题不在网格里（第一稿的「添加」格子 theme-cat:<id> 删了）；要用就在「新增样式」窗口代码区「查看示例」里选，放进代码框、点保存装上（起 id 照导入：u-<原 id>）。
//     已装的（含老用户迁移装好的、旧 id 兼容显示的）照旧显示。addCatalogTheme 只剩老用户迁移（theme-migrate.js）在用。
//     导出只剩一套一个文件（几套打成 zip 的导出删了，导入仍收 zip）；删除确认框一句改成「删了要重新导入文件（随包的那几套可以在「自定义」里的「查看示例」再装）才能再用」。
//     从文件导入的入口挪进「新增样式」窗口的「导入文件」。
//
// 老用户一次性迁移（src/ui/theme-migrate.js；纯判断 src/theme-catalog.js planThemeMigration / migrationOutcome）：
//   · 谁算老用户（isOldBrowser）：localStorage 里有 smalltalk.theme / themeHidden / guideCardPlaced / deskLayout / backupState / firstRunGuideOff 任一个。
//     判断在 src/ui/theme.js 模块求值时同步做（那时 app.js 启动代码还没跑，说明书卡还没写 guideCardPlaced——新版本第一次打开时也会写它，晚了就分不清）。
//     不是老用户 → 当场记 smalltalk.themeMigrated = '1'（全新浏览器只有默认，永远不迁）；是 → 留给 theme-migrate.js。
//   · 何时：app.js 启动末尾 initThemeMigration（不 await）。只读 / 被顶掉写入权 / 停止保存 / 恢复中（phoneWriteBlocked）不迁。
//   · 迁什么：CATALOG 四套里 themeHidden 藏起来的不装（当前在用的那套例外），theme:u-<id> 已有的跳过不覆盖；每套走 addCatalogTheme。
//     smalltalk.theme 是旧 id 且它的 u- 记录在了 → 用 theme.js chooseTheme('u-<id>') 切过去（写 smalltalk.theme 和首绘缓存 smalltalk.themeCache）；
//     切之前再查写闸、再看 smalltalk.theme 还是不是那个旧 id（用户这期间自己换了就不动）。
//   · 失败：一套失败不影响别套；只有当前那套装成了才改 smalltalk.theme；有任何一套没装成 / 没切成 → 不记标记，下次启动再试（装成的跳过）。
//     全部装成且切成了才记 smalltalk.themeMigrated = '1'，之后永不再迁（用户删掉某套不会被装回来）。
//   · 整体备份 / 镜像：迁过去的就是普通主题记录，跟着现有的走（会让备份变大：四套合计一两 MB）；旧备份里没有主题，恢复不受影响；
//     恢复带回来的 u-<id> 按现有并集规矩（本机已有的 id 跳过）。
//
// 旧 id 兼容显示（迁移前、只读标签页、迁移失败的人：smalltalk.theme 还是 princesse / mivida / senorita / bubblegum）：
//   · index.html 内联脚本照旧按 id 写 <link href="themes/<id>/theme.css">（它本来就不查清单）；
//   · src/themes.js：findTheme(旧 id) 查不到别的时返回目录那份（legacy: true，desk / decoPick 照旧）；themeOrDefault 认旧 id；themeSheet 只对目录 id（和 THEMES 里临时加的测试主题）给路径；
//     isLegacyThemeId(id) = 是目录 id 且不在 allThemes 里。allThemes() 不含旧 id。
//   · src/ui/theme.js：applyTheme / followThemeAttr 照旧能挂包里的样式文件；样式页列表当前是旧 id 时把它补在默认后面（勾选不了）；
//     chooseTheme(旧 id)：装成 u-<id> 了就换成它，没装的不能选（除非正是当前）。
//   · 认主题 id 的地方：样式里按 :root[data-theme="<旧 id>"] 写的选择器在装成主题文件时改成 u-<id>（rewriteThemeId，原来的导出 / 导入就这么做）；
//     desk.js / pickThemeDecos 走 findTheme 的登记信息（导入的有 desk / decoPick / decoData）；style.css、phone.css、topbar-tint.js、clip-look.js、
//     说明书卡（presets/guide-card.json）都不点名任何主题 id。

// ═══ 补记：猜猜看（界面名 Sphinx，2026-12-17；纯逻辑 src/phone-guess.js，写入 ui/phone/phone-store.js startGuess / revealGuess / appendReply 的 guessMarks / updateSession 里的 guessGate，
//     拼提示 phone-prompt.js + ui/phone/phone-gen.js，界面 chat-room.js「猜猜看」一节 + chat/guess-form.js，样式 phone.css 末尾「私聊 Sphinx」；只在私聊）═══
//   头一句（契约）：【用户出题的局进行中，谜底（文字和图）不出现在任何发给模型的内容里】——平时请求、重新生成、自动请求、「拼装」预览、历史、固定规则都没有；
//     谜底只存在会话的 guess 上，发给模型的东西一律不读它（只有角色出题的局才由 phone-gen.js 读出来放进最后一条 system 的提醒）。揭晓那一次起答案卡片才带谜底。
//   名字：界面上的名字只有一个常量 phone-guess.js GUESS_NAME（现在是 'Sphinx'），格子、卡片、表单、占位文字、规则文案里的游戏名都从它来；内部标识一律 guess。
//   存储（可选字段，默认不写，跟着会话进备份 / 镜像）：
//     PhoneSession.guess? = {by: 'me'|'char', answer: string, img?: 图片 id（只 by 'me'）, at: 开始时刻, mid: 开始卡片那条消息的 id}——只在进行中存在。
//       清洗 normalizeSessionGuess：answer 压成一行、≤ 40 字；by 'me' 时 answer 可以是 ''（但要有 img），by 'char' 必须有 answer；不合格 = 没有局。
//       只在私聊上认，而且开始卡片（mid）还在消息里才算（normalizeSession 读入时查、guessGate 每次写会话时查：删开始卡片 / 清空 / 往后全删 / 重新生成换掉了它 = 局跟着没）。
//     PhoneMessage.guess? = {kind: 'start'|'end', by: 'me'|'char', answer?（只 end）, img?（只 end 且 by 'me'）}（user / assistant）：两种卡片。
//       content 固定是占位 `[${GUESS_NAME}]`（现在「[Sphinx]」）：列表预览、引用快照、转发、收藏、搜索、通知、旧页面看到的都是它；开始卡片上永远没有谜底（清洗时丢掉）。
//       by 'me' 的卡片是 role user，by 'char' 的是 role assistant（带这批回复的 gen：重新生成时和气泡一起被换掉）。
//     图：phone-photo.js photoIdsOf 把会话 guess.img 和卡片 guess.img 都算作这个会话引用的图（谁引用谁删）；备份进 phone.photos，恢复时换新 id、备份里没带图就去掉 img（只有图的进行中的局随之不成立）。
//   用户出题（A）：「+」面板 more-guess → 表单 guess-form（guess-mode-random / guess-word / guess-reroll，guess-mode-custom / guess-text / guess-img-pick / guess-img-file / guess-img-preview / guess-img-clear，guess-err，guess-cancel / guess-ok）
//     → startGuess（局 + role user 的开始卡片，同一次写）→ startReply。进行中再点格子 → 小面板 guess-panel（guess-answer / guess-answer-img，guess-panel-cancel / guess-reveal）；
//     「揭晓」→ revealGuess（role user 的答案卡片，图从会话挪到卡片上）→ startReply。
//   角色出题（B）：回复里的 [出题:谜底] / [揭晓]（行里任何位置；半角 / 全角括号、【】、中英文冒号都认）由 splitReply 一律去掉、私聊里记成 guessMarks {kind, answer?, index}；
//     phone-gen.js 只在平时的请求 / 重新生成里交给 appendReply（自动请求只去掉不执行；不看规则开关）；appendReply 在事务里按现读的会话排（planGuessMarks）：
//     没有局时 [出题:X] 开局（role assistant 的开始卡片放在标记的位置），已有局（谁出的都一样）/ X 空 = 静默丢掉；有角色出题的局时 [揭晓] 出答案卡片（在标记的位置）、结束，否则静默丢掉。
//     进行中点格子 → 小面板：guess-ready「对方想好了」+ guess-mask（每个字一个●，空白原样）+ guess-peek「偷看」+ guess-abort「中止游戏」；没有「认输」、没有「取消」（两种小面板都靠点外面 / Esc / 后退键关）。
//     「中止游戏」→ phone-store.js abortGuess：直接出一张角色这边的答案卡片（guess.stopped: true），局结束；不发请求、不问确认，历史里写「[Sphinx结束｜对方中止了游戏，谜底公布：X]」。
//     用户出题的小面板只有「揭晓」。
//     「偷看」：露出谜底里随机一个字，一局只露这一个（位置在聊天室内存里，重开面板还是它）；不写存储、不发请求；
//       并记一个「待告知」（phone-gen.js markGuessPeeked，内存）：下一次【用户亲手发的】请求最后一条 system 里带一次 GUESS_PEEK_NOTE，真发出去才消耗；自动请求不带也不消耗，预览不消耗。
//   发给模型：
//     · 固定规则 GUESS_RULE（fixedRules 的 guessRule，排在 quoteRule 之后，只私聊，平时 / 自动请求一致；跟 PhoneRecord.rules.guess 走，默认开，Me 规则开关 rule-guess）。
//       开关只管教不教：关着时用户照样能出题、回复里的标记照常解析。规则关着且没有局 = 请求和没有这个功能时逐字节一样。
//     · 历史：卡片按 guessPromptText 写一行（用户出题开始 =「[Sphinx开始｜我心里想好了一个东西，你来提问猜它是什么]」，角色出题开始 =「[Sphinx开始｜你出的题，谜底已经想好]」，
//       结束 =「[Sphinx结束｜我公布了谜底：X]」/「[Sphinx结束｜谜底公布：X]」）；用户答案卡片的图按「还没被回过」的规矩给模型看一次（不能看图的通道只有文字）。
//     · 角色出题的局进行中：最后一条 system 带 guessNote（谜底 + 最多 20 问 + 猜中或用完写 [揭晓]），平时 / 自动请求都带；用户出题的局绝不带。
//     · splitReply 丢掉模型照抄的「[Sphinx…」行。
//   已知没管：重新生成换掉了带 [揭晓] 的那批，结束了的局不恢复；一条回复里标记写在行中间时卡片按「前面有字 = 放在这行后面」粗略定位。

// ═══ 补记：最后一批回复的候选（2026-12-17；只在内存：ui/phone/phone-store.js「最后一批回复的候选」一节（altMem、flipReplyAlt、updateSession 的 alts / checkAlts），
//     界面 chat-room.js 的 ↻ 那一行；私聊群聊一样）═══
//   玩法（用户定的）：手机聊天里重说（↻）成功后，被换下的那批留在内存里当候选；最后一批旁边出翻页器「‹ n / m ›」在生成过的几批之间切。
//     翻页 = 纯文字的切换：回复里的隐藏标记 / 动作（收款、收外卖、亲属卡、换头像、约定、朋友圈互动、拍一拍、Sphinx 出题 / 揭晓、搜图、表情……）在生成那一刻照原来的规矩执行一次，
//     之后翻页既不撤销也不重做；带动作的批次和纯聊天的一视同仁，都参与翻页。
//   界面：↻ 的那一行（.ph-bub-regen-row）里 ↻ 后面 span.ph-bub-swipes：按钮 room-swipe-prev「‹」/ room-swipe-next「›」（复用 ↻ 的 .ph-bub-regen 小圆按钮，到头绕回）、
//     计数 room-swipe-count「n / m」。只在 m ≥ 2 时出现；条件在 ↻ 的基础上（不在多选、卡没删、这个会话自己没在回复、没在逐条冒出来、最后一条是对方的回复）
//     再加「这个会话没有任何排着的回复」；只读 / 停止保存 / 正在恢复时禁用。翻回来的那批不逐条冒、算已读。
//   【只在内存】（2026-12-17 用户改的：最简单的做法）：存储里永远只有正显示的那一批，会话的形状和以前完全一样（没有任何新字段）；备份 / 镜像 / 恢复一行没改。
//     刷新页面 / 关掉重开 / 换设备 = 候选没了，只剩正显示的那批（用户接受的）。离开聊天室再进来（没刷新）候选还在。
//   内存：phone-store.js altMem（会话 id → {batches: PhoneMessage[][]（不含正显示的那批，按生成先后）, cur: 正显示的那批在全部里的位置（0 起）, snap: 正显示那批的 [id, 原文]}），
//     每个会话一份，总共最多 ALTS_MAX（20）批（含正显示的），再重说就丢最旧的。界面读 replyAltsOf(id) → {n, m} | null、replyAltBatch(id, t)。
//   写（都和今天的重说同一种写，附带行为一律和重说一致，不另立规矩）：
//     重说（appendReply，replaceIds 非空）照旧 replaceBatch 把旧批从存储里换掉；写成之后（updateSession 的 alts 选项）被换下的消息对象进内存候选
//       （原来就有对着这批的候选 = 插回它原来的位置），新的一批成为正显示的、排在最后。
//     翻页 flipReplyAlt(会话 id, 目标位置) = 再做一次「替换最后一批」：当前批换成目标候选里存着的消息对象（replaceBatch，同一次写，顺手标已读），换下来的进候选。
//       写回的是已经解析好的消息对象，【隐藏标记不会再执行一遍】；不发请求、不动任何计数。
//       被换下的那批上的收藏跟着没（同重说）；Sphinx 开始卡片被换下 = 局结束（同重说，guessGate），翻回来卡片在、局不回来。
//   只保留到「下一句话」：updateSession 每次写成之后核对最后一批（id 和原文逐条相同）还是不是记下的那批（checkAlts），不是 = 清掉这个会话的候选
//     ——接了任何新消息（用户发言、新回复 / 主动消息、通知条、转发、拍一拍……）、删 / 改 / 往后全删这批里的、清空。删会话、恢复备份重读也清。
//   图：被换下的那批里引用的本机图（phoneimg:）在重说 / 翻页那次写里先不删，内存候选还引用着的图别的写也不删（updateSession 的 keep）；
//     候选被清掉 / 挤掉时 releaseAltImages 另起一个小事务删掉「会话现读的、别的候选、表情 / 壁纸 / 头像都不引用」的。
//     刷新 / 关页面时候选里独有的图没人删 = 留成孤儿图（不导出、不自动删，同 phone-data.js orphanImageIds 的说明）；只读 / 恢复中被挡时同样留成孤儿。
//     实际上对方的回复里几乎没有本机图（图片气泡只有用户发的；角色的 Sphinx 卡片不带图），这条主要是兜底。
//   发给模型的历史只有正显示的那批（候选不在存储里，谁都读不到）；没有候选时请求和以前逐字节一样。搜索、未读 / 通知、列表预览、多选同理只看正显示的。
//   群聊匿名：代号盖在消息上，候选是原来的消息对象，翻页不重抽。
//   已知没管：翻回来的那批里的 unseen 等字段原样写回。

// ───── 补记：导入酒馆插件的记忆表格 ─────
//   记忆页「记忆表格」框头的「导入」：选酒馆插件 st-memory-enhancement 导出的 .json（只认文件格式 {sheet_x: {name, content: [[null, 表头…], [null, 格子…]]}, mate: {type: "chatSheets"}}）。
//   src/memory-table-import.js 的 parseSheetsFile / planSheetsImport 把六张表并进我们的三张（映射规则写在该文件顶部），产出一批 MemoryTableOp（add / set）；
//   确认后当作一次用户手改，追加到最后一条没隐藏的回复的 memoryTableEdit（ui/memory.js commitTableEdits，和手改同一条路、同样的只读 / 生成中保护）。
//   没有新的存储字段、没有新数据；people.other 的 maxLen 120 -> 300（特征列拼进去会超）。已有同名角色只填空格子、已有逐格相同的行不重复加；表满（rowCap）放不下的不生成改动，导入结果里报数。

// ═══════════════════════════ 补记：2026-12-20 手机 Chat 四件小改动 ═══════════════════════════
//   1. Sphinx 规则文字（phone-guess.js GUESS_RULE / guessNote）：游戏期间可以闲聊，闲聊不算一问。问数一直是模型自己数的（GUESS_MAX_QUESTIONS 只是写进规则的数，程序不数、不强制结束），存储没变。
//   2. 「正在输入」：不再画 .ph-bub-typing 气泡，标题栏的名字临时换成「正在输入中…」（chat-room.js header / typingNow，data-fk 'chat-typing' 挂在名字上）。纯显示，存储没变。
//   3. 朋友圈改自己帖子的文字：phone-moments.js editPostText(rec, postId, text) → {rec}|{error}，只改 text（id / at / 图 / vis / 赞 / 评论 / pending 都不动）；入口 moments-store.js editMyPost。自己的帖子上原有的「··」菜单（mo-dots）里多 moment-edit / moment-del 两项（没有单独的按钮，moment-more 已取消）。
//   4. 群成员变动：
//      a. 接话说明（phone-group.js memberChangeNote）去掉 [不发] 出口，改成「至少有一个人说一句」。
//      b. 被移出 / 退群 / 加回的角色，在它和用户的【已有】私聊里追加一条通知条（不新建会话、不发请求、不算未读、不顶会话 / 不改列表预览）。
//         消息形状复用群通知：role 'system' + notice {kind, cards:[卡 id], pv?}，只多一个可选字段 notice.pv = {name: 当时的群名（可 ''）, src: 群里那条通知的消息 id}（normalizeNotice 认；没有 pv = 群里的通知，原样）。
//         显示「TA被移出了群聊「群名」」（noticeText 的第三参数 pv）、发给模型一行「[群通知] 我被移出了群聊「群名」」（noticePromptLine）。
//         写入点只有 phone-store.js updateSession 的写成功之后（noteMembersPrivately）：群会话这一次新出现的 removed / left / join 通知，手动和演绎里 [踢出] [退群] [拉进群] 一处不漏；pv.src 相同的不重复写。
//         「群聊记忆」开着时 groupEventsFor 把私聊里已有的 pv.src 交给 groupEvents（skipNoticeIds）跳过群里那一份，同一件事在提示里只一次。
//      c. 通知条写成后再给这个角色一次「要不要立刻私聊用户」的机会：phone-store.js onMemberNudge → chat-room.js pings 队列（只在内存）→ 手机空闲时 pumpPings → startReply(…, {ping}) → phoneReply auto.kind 'ping'。
//         说明在最末尾（memberPingNote，保留 [不发]）；不执行任何隐藏标记；气泡不标 auto；不计每日主动消息次数；不受「自动消息」总开关管，但这个私聊自己的 autoMsg === false 不发（memberPingBlocked）；
//         用户有发送在排队就放弃全部；超过 2 分钟没轮上的丢掉；失败静默。

// ───── 补记：记忆表格的行数上限和导出 ─────
//   行数上限：记忆页每张表的标题行有个小数字框（data-fk `mem-table-max:<表id>`），空着 = 都保留（三张表默认都空，包括「重要的事」——原来写死的 maxRows 30 去掉了）。
//     存在外置记忆设置里，可选字段 state.memory.tableMax = {表 id: 正整数}；一个都没填时【不写这个字段】（存储形状对不用的人不变）。
//     它是「外置记忆设置」的一部分（data-inventory 的 memory 条目），备份 / 恢复 / 镜像跟着那份设置原样走；读到时一律过 memory-table.js cleanTableMax（非正整数、非整数、不认识的表 id 丢掉，上限 10000）。
//     超出的行不真删：存储里的改动一条不动，只是 trimTables 把它们从「记忆页的显示」和「发给聊天模型的表格文本」里去掉；挑法：表的状态列（TABLES 的列上声明 status: {done}）含「已完成」的先去（旧的先去），还不够再去最旧的其他行，没有状态列直接去最旧的，留下的保持原顺序。
//     给压缩模型看的「当前表格」和行号映射用完整的表；只有填表说明里「（最多 N 行）」「到上限了先删已完成的」两句用用户填的 N（没填就不写）。
//     硬上限（防模型失控地加行，超了的新增忽略）：每张表 max(100, 2N)，没填 = 100（rowCap(t, limits)）。
//   导出：框头「导出」（data-fk `mem-table-export`）把完整的表（不受上限修剪）下载成 `Juttu-记忆表格-<存档名>.json`，是上面「导入酒馆插件的记忆表格」的反方向：
//     src/memory-table-export.js buildSheetsFile 输出六张表（没内容的只有表头）：角色 → 社交表（有「其他」再在特征表写一行，进「其他重要信息」）；重要的事 → 状态含「待办」进任务表、其余进事件历史（既非空也非「已发生」的状态补在事件简述后面「（状态）」）；重要物品 → 物品表；时空表只有表头。表全空时提示「表格是空的」、不下载。没有新的存储字段。

// ═══ 补记：手机聊天记忆（2026-12-20；纯逻辑 src/phone-memory.js，整理请求 src/ui/phone/phone-memory-run.js，读写 ui/phone/phone-store.js「聊天记忆」一节，
//     界面 chat/mem-panel.js（会话菜单「记忆」）、chat/me-background.js（Me →「聊天设置」→「聊天记忆」）；私聊群聊一样）═══
//   形状（用户定的）：只记条目——「xxx 干了 xxx」一行一条；不要表格、不要整段摘要。
//   PhoneSession.mem? = {items: Array<{id, at, text}>, upto?: 消息 id, uptoAt?: 毫秒}（没有条目、也没整理过 = 不写字段；存储形状对不用的人不变）
//     items：text 一行（换行压成空格，≤ MEM_TEXT_MAX = 100 字，按码点）；at = 记的是哪天的事（模型记的 = 那批消息最后一条的时间；手写的 = 写的那一刻；0 = 不知道，不显示日期）；
//       老数据里还可能有 by: 'me'（以前标用户手写 / 手改过的）：2026-12-28 起已废弃，不再写、读时忽略（末尾「手写条目一视同仁」）。顺序 = 记下的先后。读入最多认 MEM_ITEMS_HARD = 1000 条（留最新的）。
//     upto = 已经整理到哪条消息；uptoAt = 那条的时间。那条后来被删了（删气泡、清空聊天、重说换掉）就按 uptoAt 认：只有比它新的消息才算「还没整理」
//       ——绝不因为找不到 upto 就把整段聊天当新的重发一大批。连 uptoAt 都没有（只可能是手改坏的）= 当作都整理过了。
//     读入清洗 phone-memory.js normalizeSessionMemory（phone-data.js normalizeSession 调）：坏形状丢掉、不抛错；id 缺 / 重复补确定的 'mi-<下标>'。
//     随会话进整体备份 / 镜像（就是会话的一部分，会话那条路一行没改；恢复成新会话时消息 id 不变，upto 照用）。判重签名（sessionSig）不看它：
//       备份里和本机重复的会话，本机的 mem 不动（同收藏以外的会话字段）。
//     「清空聊天记录」连记忆一起清（2026-12-20 用户定：整个 mem 去掉，条目和 upto / uptoAt 都没了；phone-store.js clearSessionMessages；uptoAt 必须一起去：会让清空后马上发的、
//       时间早于那批超前回复的消息被当成整理过了）；删好友 / 删群跟着会话一起没；消息被删 / 被重说换掉，已记的条目不动（条目是独立的）。
//   PhoneRecord.memory? = {on?: true, every?, pick?, max?, since?}（默认值不写；全默认 = 不写字段；normalizeMemorySettings / memorySettings）
//     on 总开关（默认关）；every 每攒多少条新消息整理一次（默认 60，20–300）；pick 每次最多记几条（默认 5，1–20）；max 每个会话最多保留几条（不写 = 都留；1–1000）；
//     从关变开时（setMemorySettings）：【先】把每个已有会话的 upto 定在它现在最后一条用户 / 对方消息上（只写标记、不发请求），再存 on 和 since（= 打开那一刻的 Date.now()；
//       只在 on 时写，关掉一起删）。= 刚打开不回填，关了再开也不补关着那段；since 是第二道保险（比它早的消息永远不算「还没整理」）。
//       since 不和各会话最后一条的时间取大：回复的时间常超前几分钟，拿它当全局起点会让别的会话接下来几分钟的消息都不算。
//     max 填了：写入时超出的【真删】（日期最旧的先去；trimMemoryItems）；改成一个数时已经超出的会话当场修剪（setMemorySettings）。
//     类别同「自动消息」那组（Me →「聊天设置」同一页、同样是会花额度的行为开关）：当前选择，存本机、不进备份、恢复不动（phoneForBackup 只挑预设 / 表情 / 壁纸 / 资料 / 规则 / 会话），
//       不另加恢复时的问话；镜像同样不写（mirror.js PHONE_DROP 加了 'memory'，和 auto 一样）。data-inventory 'phoneMemorySettings'。
//   整理（花额度；phone-memory-run.js tidyMemory，规矩逐条写在那个函数上面）：
//     时机只有一个：chat-room.js startReply 里【用户亲手发】的一次请求（含排队发的、断网后的重发、重试、重新生成）成功写下了回复之后，看一眼这个会话。
//       成员变动后的接话、被移出 / 加回的人的 ping（startReply 的 member）、主动消息 / 日历到点（phone-auto.js 直接调 phoneReply）都不触发。没有定时器、启动时不补。
//     memoryPlan：开着 + upto 之后（且晚于 since）的用户和对方的消息（system 行——群通知、拍一拍、扣款通知——不算）≥ every 条 → 这批 = 最近的 min(积压, 2×every) 条，upto 推到它们的最后一条。
//     能不能发：phoneAutoBlocked()（kind 不传：不归「自动消息」总开关和三个勾选管、不计每日次数）；不行 = 不发、也不推 upto。查完紧接着 claimPhone（总超时 AUTO_TIMEOUT_MS），
//       占着时用户发的消息照现有规矩排队。先 advanceMemoryUpto 落盘成功（现读核对 upto 还是算这批时的、最后一条还在）才 generate；
//       失败 / 超时 / 解析不出 / [无] = 这批就算了：不重试、不回退、界面上什么都不出现（只 console）。回复里的隐藏标记一律不执行。usageLog: false。
//     用哪个模型（2027-01-02 用户定的，整理和合并都是）：「记忆」页另选的记忆模型 state.memory.modelRef（和 RP 外置记忆压缩同一个）；
//       它没选好 / 用不了（网页版默认的 claude-code、接口被删 / 没配好、没填模型名）→ 退回手机用的模型（phoneModelRef），照常整理、不提示。
//     请求：[system 说明（每条一行「谁 + 做了 / 说了什么」、带具体的人和事、不写感想总结、最多 pick 条、已有的不重复、没有就回 [无]、只输出条目）,
//       user（双方 / 群成员的称呼 + 已经记得的事 + 这段聊天）]。不带固定规则、不带预设条目、不带角色卡正文。
//       「这段聊天」= phone-prompt.js memoryTranscriptText：复用 historyMessages 的转写（表情 / 图片 / 转账 / 外卖 / 转发 / 引用 / Sphinx / 群里谁说的），一条一行「名字：内容」，
//       群里匿名期间的行照发给聊天模型时一样只写代号（不给对照表）；只有一处不同：不带 Reading 的前文（bookCtx: false）。每条截到 MEM_LINE_MAX = 300 字。
//       max_tokens = pick × 80 + MEM_THINK_ROOM 4000（给先思考的模型留余地），temperature 0.3。
//     解析 parseMemoryReply：stripThinking 去掉思考；一行一条，去掉行首的 - • * · 和「1.」「1、」「(1)」「①」这类序号；[无] / 空行跳过；过 cleanMemText；同一次重复的留一条；超过 pick 的丢掉。
//       并进条目 addMemoryItems：和已有的去掉空白标点后逐字相同的跳过；at = 这批最后一条消息的时间；再按 max 修剪。
//   用：开关开着且这个会话有条目 → 聊天请求的最后一条 system 里、关联存档的记忆（rpMemory）后面一段（buildPhonePrompt args.chatMemory = chatMemoryNote）：
//       你记得的事：
//       12-20 阿明说周末想去看海
//       ……（每条一行「M-D 文字」；会话的预设不跟随现实时间 = 不写日期，followsRealTime）
//     不进第一条 system（固定规则那条和自动请求逐字节一致）；平时 / 自动请求（主动消息、日历、接话、ping）都带、位置一致；「拼装」预览走同一条路。
//     开关关着 / 没有条目 = 不放这个参数，请求逐字节不变。开关关掉 = 不再整理也不再带，条目留着。历史条数（预设的 history）不动。
//   界面：Me →「聊天设置」一组「聊天记忆」：开关 mem-toggle、数字框 mem-every / mem-pick / mem-max（占位「不限」，清空 = 不限）、一行说明会多发一次请求。
//     会话菜单「记忆」room-mem（关联存档 / 群聊记忆后面）→ 页内弹框 mem-panel（2026-12-20 改版：只有标题行最右一个按钮 mem-add，没有清空 / 关闭 / 提示字 / 「手写」标记）：
//     mem-add 弹出日期（mem-date，只到天，存那天本地中午的 at）+ 文字的表单；mem-list 里一行一个 mem-item（日期 + 文字），行左滑露出 mem-del、右滑露出 mem-edit（改成空 = 删掉），电脑右键「改 / 删除」。
//     写入一律 phone-store.js（addMyMemory(id, text, at) / editMyMemory(id, itemId, text, at) / deleteMemory / addModelMemoryItems / advanceMemoryUpto / setMemorySettings），写前 guard，只读时拒绝。
//
//   Reading 分享带前文（同一天；纯逻辑 src/phone-bookctx.js，界面 reading-reader.js / reading-send.js、chat-room.js「附带前文」）：
//     PhoneMessage.bookCtx? = {title: 书名（≤ 100 字）, before: 选中位置之前的正文（≤ BOOK_CTX_MAX = 200000 字，超了留最后那段）}，只在 role 'user' 的文字气泡上（快照；没带不写字段）。
//       读入清洗 normalizeBookCtx（phone-data.js normalizeMessages）：形状不对 = 丢掉字段、消息留着。随消息进备份 / 镜像（发过之后也留着，只是不再发给模型）。
//     字数：PhoneRecord.bookCtxLen?（Me →「聊天设置」→「分享划线」，data-fk book-ctx-len；0–200000，默认 BOOK_CTX_DEFAULT = 10000 不写字段，0 = 不带；normalizeBookCtxLen / bookCtxLenOf）。
//       类别同 PhoneRecord.memory：当前选择，不进备份、不进镜像（PHONE_DROP），恢复不动。用户 12-20 定：一千字对小说太少，改成可调、默认一万。
//     取：Reading「发给…」时 textBefore(segs, 选区起点, 字数)（reading-send.js 在读完手机数据之后按设置现取）：往前最多那么多字（跨段用换行连），
//       被截断时从窗口前半里第一个换行 / 句末标点后面起；取不到位置 / 字数 0 = 不带（没有小条）。
//     【只给模型看一次】（用户 12-20 定，照图片的路数）：buildPhonePrompt 只给 freshUserMessages（还没被模型回过的用户消息，认回复上的 unseen）里带 bookCtx 的那几条加前文；
//       不打标记、存储不变——模型回过之后，这条在之后的请求里只剩用户写的字。重说那批回复时 phone-gen.js 先把那批从历史里去掉，这条又是「没回过」，照带；
//       排队合并发送时一批里带前文的都带；自动请求（主动消息、日历、接话、ping）一律不带（phonePromptFor 给 args.skipBookCtx）。「拼装」预览走同一条路，如实反映下一次带不带。
//     草稿：chat-room.js prefillDraft(id, text, {bookCtx}) → 内存里的 ctxDraft（一次只有一个），输入框上方 ctx-bar「附带前文（N 字）」+ ctx-drop（×，只去前文、正文那段字不动）。
//       离开这个会话 / 刷新就没了；发送时同引用：有正文文字才带、挂在第一个普通文字气泡上（sendUserText 的 bookCtx），发成功才清。
//     显示：气泡只显示用户写的字，正文下面一行小字 bub-ctx「附带了《书名》的前文」。
//     发给模型：historyMessages 里这条消息的文字前面加「[《书名》里，这段话之前的内容：…]」再换行接正文（前文里的「]」换全角；和引用 / 转发在同一处）；只在上面说的「还没被回过」时加。
//       记忆整理的转写不带前文；多选转发、引用、复制、收藏、列表预览都只用 content，不带前文。没有 bookCtx 的消息 = 请求逐字节不变。
//
// ── 补记：查书（2026-12-20，用户定的；纯逻辑 src/phone-booklook.js，执行在 ui/phone/phone-gen.js phoneReply / lookUpBook） ──
//   模型想知道用户 Reading 书架上某本书的具体内容时，单独一行写 [查书:书名｜关键词]；程序在本机按书名找书、全文搜关键词，把命中的段落附上【再问模型一次】。
//   【存储形状不变】：消息、会话、书都不加字段；查到的段落只在那一次请求里，不存、不进历史，之后模型想再看就再查。
//   规则：BOOK_RULE，fixedRules 的 bookRule（第一条 system，猜猜看后面、匿名前面），私聊群聊同一版，平时 / 自动请求一致；
//     只在【书架上至少有一本书】时拼（phonePromptFor 读 reading-store.js loadIndex，有缓存、读不出来当空书架）——书架空 = 请求逐字节不变。
//     开关 PhoneRecord.rules.book（phone-data.js RULE_IDS 多了 'book'；Me →「聊天设置」→「规则」里「查书」，data-fk rule-book / rule-book-on，默认开）；
//     照引用 / 猜猜看：开关只管教不教，关着时回复里的标记照常解析、照常查。
//   解析：splitReply（phone-reply.js）在行里任何位置去掉 [查书:…]（半角 / 全角方括号、【】、中英文冒号；书名和关键词之间 | 或 ｜，只认第一个），永远不显示；
//     书名两边《》去掉；关键词按空格 / 顿号 / 逗号拆、去重，最多 BOOK_KEYS_MAX = 8 个；只有书名也认（keys = []）。
//     返回值多一个可选的 bookLook = 这一批里【第一个】标记 {title, keys}（后面的不要）；没有就不带这个字段。流式中写到一半的不交给「正在输入」。
//   执行（phoneReply）：只在第 0 轮、用户亲手发的 / 重说 / 排队发的请求里、这一轮正常结束（没出错没被停）时；自动请求（主动消息、日历、成员接话、ping）只去掉不查。
//     第 0 轮的气泡照常写下（模型可能先说一句「等我翻翻」；只写了 [查书] 一行 = 什么都不写，也不算「回复是空的」）→ lookUpBook → 现读会话、同一套 phonePromptFor
//     （新参数 bookNote → args.bookNote）发第 1 轮。第 1 轮回复里再有 [查书] 不执行（只有 round === 0 会设 lookAt）：每次用户发送最多追加一次请求。
//     两轮写下的气泡同一个 gen = 同一批（↻ 整批换掉、重新走一遍；翻页候选按整批记：appendReply 新选项 extend，候选原来对着前半截就留着、快照换成整批）。
//     第 0 轮只写了标记、没写气泡时，要换掉的旧批在第 1 轮接着换。手机整段时间占着（标题「正在输入中…」、用户新发的进排队、自动请求不发）。
//     第 1 轮失败：第 0 轮的气泡留着，错误照「亲手发的请求失败」提示（返回值 added 含第 0 轮的数）。
//     第 1 轮回复里其它隐藏标记照【重新生成】那条线：收款、外卖、换头像、朋友圈、亲属卡、拍一拍、Sphinx、日历执行；群里的成员变动不执行。
//   认书 matchBook(书名, 书架)：两边 bookNameKey（去《》、扩展名、空白、标点符号，转小写）后相等或互相包含就算中；比书名（导入时默认是文件名）和 author（有才比）；
//     多本都中：完全相等 > 包含比例高 > 书架上靠前。书名为空 = 没对上。
//   搜 searchBook(全文, 关键词)：每个关键词一个 indexOf 循环（不拼正则；英文字母不分大小写，只换 A–Z 保持下标对齐），每词最多 BOOK_LOOK_HITS_PER_KEY = 500 处、
//     整次最多 BOOK_LOOK_MS = 400 毫秒；段落 = 一行；段落 ≤ 700 字整段取，否则取第一处命中前后各约 300 字、在句子边界截；
//     同段命中关键词多的优先，其余按书里先后；最多 BOOK_LOOK_SNIPS = 8 段 / BOOK_LOOK_TOTAL = 6000 字；按书里先后排、重叠 / 紧挨着的合并；每段标「约 N% 处」。
//     没给关键词 = 书的开头约 BOOK_LOOK_HEAD = 1000 字。全文 = book:<id> 的 segs 用换行连起来，只在内存里用，不写进存储、日志。
//   说明（bookLookNote，放在整个提示最末尾 = autoNote 的位置，前缀不动）：四种，都以「（这不是对方发来的消息。）」开头，都要发（对不上不许静默）——
//     找到有命中 bookFoundNote / 找到没命中 bookMissNote / 没给关键词 bookHeadNote / 书架上对不上 bookNoBookNote（列书架最多 10 本，多了「等 N 本」，让模型问对方是哪本）。
//     书架 / 正文读不出来 = 当「对不上」。
//
// ═══ 补记：只发聊天消息（2026-12-20）═══
//   固定规则 PLAIN_RULE（phone-data.js；fixedRules 的 plainRule；PhoneRecord.rules.plain，phone-data.js RULE_IDS 多了 'plain'，默认开、只写关掉的；
//   Me →「聊天设置」→「规则」里「只发聊天消息」，data-fk rule-plain / rule-plain-on）：劝模型别在聊天里写状态栏 / 变量更新块 / HTML / 代码块这类给正则用的格式（手机气泡不跑正则，会原样露出来）。
//   私聊群聊同一版，平时 / 自动请求都拼（第一条 system 逐字节相同）。位置：buildPhonePrompt 的规则段里最靠前——群格式（有的话）之后、搜图规则和所有标记规则之前。
//   开关只管教不教，没有对应的解析。最后一句「本规则列出的方括号标记不受这条限制，照常使用」是防模型把 [图片:…]、[收款] 这类程序标记也当格式不写。

// ── 补记：启动时自动刷新模型列表（2026-12-20）──
//   src/ui/models-autorefresh.js initModelsAutoRefresh()，app.js 启动末尾 import().then 调一次。
//   每个接口一个开关 autoModels（Endpoint / PublicEndpoint / 备份里的接口项 / 保险箱公开缓存都可选带）：默认开；【只在关掉时】写 autoModels: false，开着不写字段（老接口 = 开）。
//     读入一律严格：只有 === false 才算关，别的值（"false"、0、null…）丢掉当开。共享规则在 openai-shared.js（sanitizeEndpoints / publicEndpoint / newEndpoint(body.autoModels) /
//     patchEndpoint(patch.autoModels：false 写、true 删字段、别的忽略)）——本地版服务端和网页版直连都用它，server.mjs 不用改；备份 backup.js cleanOneEndpoint 带、ui/backup.js 恢复新建接口后补写；
//     导出（llm.js / llm-direct.js / llm-vault.js exportEndpointsForBackup）带；保险箱：开关不是秘密，画在主页面（接口行 / 保险箱添加按钮上方的勾选框），走现有 updateEndpoint 消息
//     （vault-protocol.js 校验 autoModels 必须是布尔，vault-ops.js 转给 patchEndpoint，llm-vault.js storeEndpoint 写进公开缓存）。手动「获取模型列表」不受它影响。
//     界面：添加接口表单里一个默认勾着的「自动刷新模型列表」（data-fk ep-auto-models，自动 / 手动添加共用；保险箱模式的添加区也有同名一个）；接口行展开后同名开关，改了立刻存。
//   做什么：对每个 type 'openai'、ready、有 baseUrl、autoModels !== false 的接口（接口页有「获取模型列表」按钮的那些；命令行类内置接口跳过）调 llm.js fetchEndpointModels(id)——
//     和手动按钮同一个函数，三种后端（本地版服务端代查 / 网页版直连 / 保险箱代发）各走老路，不碰 key；结果（models、modelsFetchedAt、modelCtx）由它自己落存。
//   时机：接口列表读回来（onEndpointsChange）+ 约 1.5 秒后的空闲时刻，每次页面加载一次、一个接口一个接口来（不并发）、每接口最多一次请求、失败不重试；没有定时器，回到可见 / 切页签都不触发。
//     保险箱模式：app.js 先 await runVaultBoot 才走到这里；锁屏上点了「跳过」= 保险箱锁着，fetchEndpointModels 抛 vaultCode 'locked'（请求发出前），整轮停下。
//   不做：只读标签页 / 写入权被顶 / 停止保存 / 暂停 / 正在恢复备份时整轮不发（结果要落存）。
//   失败静默：保留原名单，不弹提示、不亮红点、不碰接口页文字；只 console.info 一行「smalltalk: 启动时自动刷新模型列表失败（<接口备注>）：<原因>」，原因里的网址一律抹成 [地址]，后端的报错本来就擦过 key。
//   不改选择：只把新的接口对象换进 ui.endpoints（model-picker.js setEndpoints，选择器跟着重画），state.chatModel / 记忆 / 手机各自选的模型一概不动，不在新名单里也不清、不提示。
//   不重画「接口」页：那页每次进入都重读（app.js onSettingsPage），所以正在填的表单不会被冲掉；正开着的那一页要下次进入才见到新名单。
//   测试开关：cookie smalltalk_test_no_models_refresh=1（browser-tests/harness.mjs setNoBootPhone 默认放；modelsRefresh(h, true) 去掉后刷新）。

// ── 补记：桌宠（2026-12-21，第一版）──
//   手机里待着一只自带的像素狐狸，碰一碰有反应。全部本地动画：不发任何请求、不新增任何 IndexedDB 数据、不进备份 / 镜像；只有三个 localStorage 设备偏好（data-inventory.js 登记）：
//     smalltalk.pet = '1'（开关，默认关、只在开时写）、smalltalk.petRp = '1'（「在 RP 页也显示」，默认不勾）、smalltalk.petPos = JSON {x, y}（0–1 比例，相对活动范围；拖过才写）。
//   代码：src/pet-pack.js（素材包校验 / 取帧，纯数据）、src/ui/phone/pet/pet-prefs.js（偏好 + 按需加载引擎，叶子模块）、pet.js（引擎）、pet-acts.js（动作表：帧、时长、气泡）、
//     pet-settings.js（Settings「样式」页最下面「桌宠」一栏，data-fk pet-toggle / pet-rp）。app.js 末尾 import(pet-prefs).initPet()：关着什么都不做（不取素材、不建元素）。
//   素材包（自带的是 pets/fox.json，进打包白名单 / 离线缓存）：
//     { format:'smalltalk-pet', version:1, id, name, kind:'grid', size:[宽, 高], palette:{ 单个字符: '#rgb' | '#rrggbb' | '#rrggbbaa' | null }, frames:{ 帧名: [h 个字符串，每个 w 个字符] } }
//     '.' 永远透明；palette 里 null 的字符也透明。尺寸 1–128、帧 ≤ 64、帧名 [A-Za-z0-9_-]；行宽不齐 / 用了 palette 里没有的字符 / 没有 idle → 整个拒收。
//     引擎不写死尺寸、颜色、帧数：按格子数取整数倍放大到约 64px（窄屏）/ 96px（宽屏）。
//     约定帧名：idle、blink、breath、tail1、tail2、ear、happy、startled、angry、sleep1、sleep2、held。缺哪帧就画 idle；可选的小动作（眨眼、摆尾、抖耳）缺帧就不做。只有 idle 也能跑。
//     以后的 kind:'images'（每帧一张图，兼容酒馆立绘包）留了位置：这一版 parsePetPack 明确拒收（「这一版还不支持图片素材包」）。导入 / 导出 / 分享素材包都没做。
//   显示：元素 div.pet[data-fk="pet"]（挂 <body>，fixed，z-index 21：高于手机 19、低于页内弹框 25），里面一个 canvas + 小气泡；
//     data-pet-state = idle | sleep | startled | angry | happy | held（测试靠它）；data-pet-frame = 正画着的帧名；data-pet-bubble = 正冒着的气泡（! ? heart note wait zzz anger）。
//     手机开着（#phone[data-open="1"]）且不在锁屏、没有保险箱锁（data-view ≠ lock、没有 data-vault-lock）→ 在手机壳矩形里；手机收起 → 勾了 petRp 才在、范围是视口；别的情况 hidden。
//   动作（时长都在 pet-acts.js PET_MS）：自己待着 idle↔breath 呼吸、3–6 秒眨眼、偶尔摆尾 / 抖耳；2 分钟（本地 23–6 点 30 秒）没人碰就睡（sleep1↔sleep2 + zzz）。
//     点一下 startled（睡着时冒 ?）；2 秒内 ≥ 4 下 angry；鼠标不按键在身上来回移动 / 按住不动 0.4 秒 = happy；按下移动 > 6px = held 跟手拖，松手弹一下、记位置（haptics.js 'lift'）。
//     对页面上的事（只读）：Chat 未读数变多（phone-store.js onPhoneChange / unreadTotal，起点等 ensurePhoneLoaded 之后）→ startled 再 happy + !；Music 在放（player.js isPlaying）→ 待着时轻晃、偶尔 ♪；
//     聊天室标题栏挂着 data-fk="chat-typing"（chat-room.js typingNow 没导出，MutationObserver 只盯 Chat 的标题节点）→ 冒 …。
//   省电：没有常驻 rAF，只有一个"下一步"定时器、帧变了才重画；不显示 / 页面隐藏时停表；prefers-reduced-motion 下不做自发动画，只响应触碰。
//   测试开关：cookie smalltalk_test_pet_fast=1 → 没人碰 3 秒就睡（浏览器测试 pet-ui 自己放；harness 不默认放）。

// ── 补记：桌宠素材包的存储（2026-12-21，第二步；和上一节冲突的以这里为准）──
//   多只桌宠：自带的只有狐狸（pets/fox.json，id 'fox'，不进存储、删不掉、能导出）；用户导入的一只一条 IndexedDB 记录。
//   当前选择 localStorage smalltalk.pet 改义（不再是开关）：没有这个键 = 不用桌宠（样式页「无」）；'fox' = 自带的；'u-…' = 导入的那只。
//     旧值 '1'（第一版的开关开着）读作 'fox'（不回写）；认不出的值当「无」。当前选择：不进备份、恢复不动、镜像不写。
//   pet-prefs.js 对外（引擎 pet.js 和样式页用；签名固定）：
//     currentPetId() → '' | 'fox' | 'u-…'；petOn() = currentPetId() !== ''；
//     async currentPetPack() → parsePetPack 解析好的 PetPack | null：「无」= null；选的那只已经不在了（store 里没有 / 记录坏了）= 清掉偏好（= 无）并返回 null；
//       只是暂时取不到（pets/fox.json 网络不通、读存储抛错）= 返回 null、不动偏好。
//     async choosePet(id)（'' = 无）：写偏好，再 restartPet()；restartPet()：引擎已加载就 stopPet，选了就 startPet（按新的那只重来）。
//     builtinPetRaw()：自带素材包原文（fetch 一次缓存，失败下次再取）。setPetOn(on) 留作旧入口（开 = 没选过就选狐狸）。
//     pet.js loadPack() 改成调 currentPetPack()（以前 fetch pets/fox.json）。
//   存储（data-inventory.js STORE_KEYS.pet）：键 pet:<id>，id 一律 /^u-[a-z0-9_-]{1,30}$/（自带的 id 不许以 u- 开头）。
//     PetRecord = { v: 1, id, name, kind: 'grid', size: [宽, 高], palette: { 单个字符: '#rgb'|'#rrggbb'|'#rrggbbaa'|null }, frames: { 帧名: string[] }, importedAt: ISO 串 }
//     frames 只有 PET_FRAME_NAMES 里的名字（按那个顺序）。读档一律过 normalizePetRecord：形状不对 = 当没有（列表不出、选着它的回到「无」），页面照常打开。
//   文件「<名字>.juttu-pet.json」= { format: 'smalltalk-pet', version: 1, exportedAt, id（导入的去掉 u-；狐狸是 fox）, name, kind: 'grid', size, palette, frames }。
//     【第五步】导出只有一次一只（样式页格子菜单）；"多只打成 zip"的导出随选择模式去掉了。导入仍收几只打成的 zip（老文件、手打的包）。
//   导入校验（纯函数 src/pet-store-format.js cleanPetData / parsePetFile，test/pet-store-format.test.mjs）：
//     只收 kind 'grid'（'images' 拒收并说明）；文件 ≤ 100 万字、名字 ≤ 40 字（超了拒收不截断）、调色板 ≤ 64 个字符、原始帧 ≤ 64、宽高 1–128；
//     颜色只许 #hex（别的 CSS 进不来；画图只走 canvas putImageData）；认不出的帧名丢掉（提示里说丢了几个）；没有 idle / 行宽不齐 / 用了调色板外的字符 → 拒收；
//     只取认识的字段重拼一份，别的字段一律不存。zip：≤ 64 个条目、解开 ≤ 32 MB，只取 .juttu-pet.json。
//   导入流程（ui/phone/pet/pet-pack-ui.js importPetFile）：过写闸 → 校验 → 和已有的某只（含自带狐狸）内容一模一样（petFingerprint：名字 + 尺寸 + 调色板 + 各帧）= 不导、提示「已经有了」→
//     id = u- + 文件 id（小写清洗，theme-pack.js cleanIdPart）；id 撞了且名字相同 → 问「取消 / 覆盖 / 另存一只」（默认焦点、主按钮是「另存一只」），名字不同 → 直接另存（-2、-3）。
//     不自动换过去；覆盖的正是当前那只 → restartPet。
//   删除：格子菜单「删除」确认一次、真删（第五步起一次一只）；删的是当前那只 → choosePet('')（= 无）。自带狐狸不能删（它的菜单没有「删除」）。
//   整体备份：顶层 pets: PetRecord[]（按 importedAt 排；没有就没有这个字段）。恢复（planPetImport）：取并集、只比内容——和本机某只一模一样的跳过，
//     内容不同但 id 被本机占了 → 换新 id 加进来；本机的不删不改；空浏览器同样；坏的跳过并计入跳过。和别的新记录同一个事务写。摘要字段 petsAdded / petsDup。
//     镜像：桌宠/<名字>.json（整条记录，mirror.js kind 'pet'）。酒馆导出不带（tavern-ui.js 自己的白名单）。Feedback / Ideas 不碰。
//   样式页（pet-settings.js，样式页最下面；第五步改）：分隔行「导入桌宠」pet-import（+ 文件框 pet-file）；没有「选择」和选择模式了
//     → 网格：「无」pet-pick:none、狐狸 pet-pick:fox、导入的 pet-pick:<id>（格子 section.pet-cell[data-pet-id][data-on="1" = 当前]）。
//       每只（「无」除外）预览框内侧右上角「⋯」按钮 pet-menu-btn:<id>（.btn，和 pet-pick 是兄弟，点它不选中）→ 菜单（chat-ui.js popupMenu，data-fk pet-tile-menu）：
//       「编辑」pet-edit = 页内弹框 pet-edit-dialog「编辑桌宠：<名字>」（openDialog，Esc / 后退键 / 点外面 /「完成」pet-edit-done 关），
//         里面是这一只的帧 pet-frames（导入的图片包才有：素材朝向、各动作几帧、删动作、添加图片）和语录 pet-talk（data-fk 同原来铺在格子下面时）；
//       「导出」pet-export-one（这一只）；「删除」pet-del-one（确认一次；狐狸没有这一项）。
//     【第六步改】「在 RP 页也显示」pet-rp（span.pet-rp-row）在分隔行上、紧跟「导入桌宠」的右边（选「无」时灰着；窄屏 ≤ 900px 不显示）；
//       「吃什么」pet-food 挪进「编辑」弹框（语录下面），样式页这一栏只剩一行按钮 + 格子。
//     预览不存：idle 帧现画到 canvas（位图 = 格子数，pixelated）。class 全是 pet- 自己一套（不借 .st-theme-*，主题测试按它们全页数格子）。
// ── 补记：桌宠的活动范围和"沿"（2026-12-21，第二步引擎；和「补记：桌宠」第一节冲突的以这里为准）──
//   活动范围（pet.js computeWhere，where = null | 'phone' | 'win'）：
//     普通锁屏 / 保险箱锁屏上一律不出现（手机开着但 data-view = lock 或有 data-vault-lock → null，勾了 RP 也一样）。
//     窄屏（≤ 900px）：手机开着且过了锁屏 → 'phone'（范围 = 手机壳矩形）；手机收起 → null，**勾没勾 petRp 都不显示**。
//     宽屏没勾 petRp：同上（手机收起就不在）。宽屏勾了 petRp：'win'（范围 = 整个窗口），手机开着时也能拖到壳外、收起手机留在原地。
//   位置 smalltalk.petPos = JSON { x, y, w?: { x, y } }：x / y 是 'phone' 范围里的比例（第一版的形状，老数据原样能读）；w 是 'win' 范围里的比例。
//     两种范围各记各的；换到一种还没记过的范围时，按眼下在屏幕上的位置换算（看着不动）。拖过 / 落到沿上 / 掉到底才写。窗口缩放、宽窄屏切换、勾选变化时按比例夹回范围。
//   沿（种类表 src/ui/phone/pet/pet-ledges.js LEDGES，选择器都集中在那里、注明来源文件；以后加一种只加一行）：
//     tile    桌面应用图标的上沿（.ph-home .ph-grid > .ph-tile[data-app] 里的 .ph-tile-plate；被 desk.js 拎起来 = .ph-desk-lifted → 当作没了）
//     panel   桌面小面板的上沿（bubble gum 的 .ph-desk-panel、桌面上的正在播放小条 [data-fk="mu-bar-home"]）
//     compose 聊天室发送栏 .ph-chat-compose 的上沿（多选时 / 离开聊天室时看不见 → 没了）
//     ground  地面：手机开着时 = 手机壳最底边（左右 = 手机壳）；范围是 'win' 时另有窗口底边。
//     界面上的沿只在手机开着且过了锁屏时才算；元素自己或祖先 hidden、量不到宽高、上沿不在手机壳矩形里 = 不在。
//   吸附：松手时桌宠水平中心落在某条沿的左右范围内、脚底离沿上方或下方不超过 PET_MS.snapReach（28px）→ 站上去（脚底 = 沿的上沿，左右不变）；
//     够得着多条取最近的；都够不着 = 往下掉（和下面"沿没了"同一条路：fall → 落到正下方最近的沿，没有就是地面）。
//     【第五步改，用户定的】没有"悬空"这种稳定状态：松手一定落到某条沿上。脚底 = 元素底边 − idle 帧最底下一行不透明像素以下的透明边（放大后）。
//     刷新 / 重新显示时按记下的位置摆好，稳定显示时（手机打开动画走完）核对一次：脚下正好有沿（容差内）就站上去，没有就掉下去（老用户存着的悬空位置同理）。
//     正下方什么都没有（刚换了活动范围，人在手机壳外）：先按这种范围记的比例摆回范围里再掉。
//   站着时：跟着那条沿挪（桌面重排、发送栏长高 / 被键盘顶起、窗口缩放、手机壳被拖动）；沿没了 / 看不见了 → 掉到正下方最近的一条仍在的沿，没有就是地面
//     （状态 'fall'、画 held 那一帧，CSS transition 走 top，时长按距离 PET_MS.fallPer100 × √(距离/100)，夹在 fallMin–fallMax；落地 = PET_ACTS.land：startled 一帧 + 落地弹一下）。
//     掉到一半被抓住 = 停在手里、算拎起来（held，松手照常吸附 / 再掉）；不显示 / 页面隐藏时掉到一半 = 直接算落到了。prefers-reduced-motion 下不播下落，直接到位。
//     观察（都是只读，不改桌面 / 聊天室的行为）：站着的元素和它到 #phone 为止每层祖先的 hidden / class / style、子节点增删（MutationObserver），
//     它自己的尺寸（ResizeObserver），window resize、visualViewport resize、#phone 的 data-open / data-view / data-vault-lock / style；一有变化排一次 rAF 重量，没有常驻轮询。
//   对外：data-pet-state 多一个 'fall'；data-pet-ledge = 正站着的沿的种类（tile | panel | compose | ground | bubble | image；被拎着 / 刚摆出来还没核对脚下时没有）；data-pet-foot = 脚下透明边的像素数（测试用）。
// ── 补记：桌宠的走路、吃和带字气泡（2026-12-21，第三步引擎；只在现有的字符格子包上做行为）──
//   新的约定帧名（都可选，缺了就不做那件事 / 退回旧帧）：walk1、walk2…（走路，按编号轮着放；没有 walk1 就不走）、fall（下落；没有借 held）、
//     eat1、eat2（吃；没有 eat1 就不吃）、music（戴着耳机待机：放歌且自己待着时代替 idle / breath；走、睡、拎、掉、各种反应照常用各自的帧；歌停回 idle）。
//     自带狐狸 pets/fox.json 都画了（临时画稿），调色板多了一个 'h'（耳机蓝）。第四步起 src/pet-pack.js PET_FRAME_NAMES 已经收了这几个名字（导入 / 导出不再丢）。
//   取帧接缝：第四步改名 pet.js frameSource(pack)，签名见「补记：桌宠的图片帧、语录和「吃什么」」（这里原来写的 petFrames(pack) / image() 作废）。
//   朝向：data-pet-facing = 'left' | 'right'；素材默认朝左（ART_FACES），朝向和它相反时 .pet 挂 .pet-flip，CSS 给画布 scale: -1 1（单独的 scale 属性，
//     不和一次性动画的 transform 抢）；小气泡 / 带字气泡是画布的兄弟元素，不翻。朝向停下后保持，不存。
//   走路（data-pet-state 'walk'）：站在某条沿上（被拎着、正在掉不走）、自己待着时，每隔 PET_MS.walkMin–walkMax 有 walkChance 的机会走一段 walkDistMin–walkDistMax 像素，
//     一半机会先掉头；速度 walkSpeed 像素 / 秒，每 walkFrame 换一帧挪一小段（.pet-walk 给 left 加同样时长的线性过渡）。水平中心不出这条沿的左右、元素不出活动范围，
//     到头就转身接着走完。沿太窄（可走范围不到两步）不走。被按住 / 拎起 / 睡着 / 正在反应 / 掉 / 不显示 / 页面隐藏 / prefers-reduced-motion 时不走；
//     走的过程中脚下的沿没了照旧掉。走完 / 被打断都记位置（同 petPos 规矩）。
//   新的沿（pet-ledges.js LEDGES）：image = 聊天室消息里的图片（.ph-chat-msgs[data-fk="chat-msgs"] .ph-bub[data-id] 里的 img.ph-bub-photo / img.ph-bub-img）、
//     bubble = 消息气泡（同上的 .ph-bub[data-id]，不含 .ph-bub-sticker / .ph-bub-photobox）。上沿要露在聊天滚动框的可见范围里，否则算没了。
//     跟随：站在这两种上时，聊天滚动框的 scroll 事件排一次 rAF，只重量站着的那一个元素；聊天室重画后元素换了，按消息 id（图片再加第几张）找回同一条，接着趴不掉。
//     滚出可见范围 / 消息没了 = 掉到正下方最近的沿（常是发送栏）。def 上多了可选字段 clip（滚动框选择器）、key(el) / find(key)。
//   吃（data-pet-state 'eat'）：没人碰满 PET_MS.eatAfter（180000）再随机晚 0–eatJitter、正趴在桌面图标（tile）/ 聊天气泡（bubble）上（PET_EDIBLE）、包里有 eat1 →
//     播 eat 帧 eatBites 口（每口 eatBite），同时脚下那个东西（图标 = 方板 .ph-tile-plate，气泡 = .ph-bub）从上往下分 eatBites 口消失；吃完 eatRegrow（15000）后
//     用 regrow 毫秒从下往上长回来，然后彻底复原。一次待机（上次被碰之后）只吃一个，长回来之前不吃第二个。
//     和睡的关系：脚下有能吃的、这一轮还没吃过时不睡（等着吃）；吃完或脚下没东西可吃才按原来的 sleepAfter / sleepAfterNight 睡。
//     纯假象（硬规矩）：只在那个元素上放一段 Web Animations 的 mask 动画（mask-position 移动的渐变，不碰 CSS 的 animation / transition 属性）+ 标记 class
//     .pet-eaten / .pet-regrow；不删节点、不改存储、不动消息、不发请求；mask 不影响点击命中，被吃掉的图标照样能点开应用。复原 = 取消动画 + 去掉 class，不留东西。
//     立刻复原：桌面进入拖动（.ph-desk-dragging / .ph-desk-lifted）、元素被重画掉（聊天室重画 = 直接恢复原样）、手机收起 / 回锁屏、桌宠被收起或换一只、刷新。
//     被吃掉的东西仍算沿（位置还在），桌宠不掉。
//   带字气泡：pet.js 导出 say(text, {ms?}) → boolean（实例上同名方法）。元素 span.pet-say[data-fk="pet-say"]，显示时 .pet 上 data-pet-say="1"。
//     文字按 textContent 放（不解析 HTML），空白合并、超过 sayMaxChars 截断加「…」；自动换行，最宽 min(240, 活动范围宽 - 16)，头顶居中、左右夹在活动范围里、
//     头顶放不下放脚下。时长 = ms 或 clamp(sayBase + sayPerChar × 字数, sayMin, sayMax)。再说一句换掉上一句。说话期间符号小气泡让路（不显示、data-pet-bubble 不写）。
//     不显示时（锁屏、收起）返回 false；隐藏时正在说的收起。这一步不接任何语录来源。
//   测试开关（cookie，真实用户没有）：smalltalk_test_pet_walk=1（间隔 0.6–0.9 秒、必走）、smalltalk_test_pet_eat=1（2.5 秒就吃、不随机晚、吃完 3 秒开始长回来）。

// ── 补记：桌宠图片包和语录（2026-12-21，第三步数据层；和「补记：桌宠素材包的存储」冲突的以这里为准）──
//   代码：src/pet-images.js（图片包的纯规则：认文件名、zip 分包、文件头读宽高、上限、记录清洗、导出清单、格子图切分 / 裁边对齐、追加 / 删帧）、
//     src/pet-talk.js（语录记录、提示词、解析回复、恢复时的并集）、src/pet-pack.js（两种 kind 共用的读取接口）、src/pet-store-format.js（normalize / 指纹 / 备份并集认两种 kind）；
//     界面 src/ui/phone/pet/pet-images-ui.js（解码缩小编码、格子图弹框、添加图片、删动作）、pet-talk-ui.js（存储读写、请求、选卡弹框、语录编辑）、pet-pack-ui.js（导入路由、storePet、导出）。
//   没有配件、没有"头的位置"：戴耳机就是普通的约定帧名 music（"戴着耳机待机"，放歌且待着时引擎用它，没有就照常 idle）。
//
//   ■ 图片包记录（IndexedDB pet:<id>，id 一律 u- 开头，和格子包同一种键）
//     PetImagesRecord = { v: 1, id, name（≤ 40 字）, kind: 'images', frames: { 帧名: PetImage[] }, importedAt }
//     PetImage = { src: 'data:image/webp;base64,…' | 'data:image/png;base64,…', w, h }   // w / h 1–PET_IMG_SIDE（256），src ≤ 60 万字
//     图存 data URL（和主题 theme:<id> 的 images、手机图 phoneimg:* 一样）：整条记录就是一个 JSON，进整体备份 / 镜像不用另拆二进制文件。
//     帧名 /^[a-z0-9_]{1,40}$/，不限在约定名单里（酒馆立绘包的 joy / neutral……原样收）。存的顺序：约定名单里的按名单在前，别的按字母。
//     约定帧名（给画素材的人看，PET_IMAGE_FRAME_NAMES）：idle、walk、sleep、eat、happy、held（被拎起）、fall（下落）、startled、angry、blink、breath、music（戴耳机待机）。
//     上限 PET_IMG_LIMITS：一只 ≤ 64 张、zip ≤ 300 个条目、单张文件 ≤ 8 MB、解开总共 ≤ 32 MB、原图 ≤ 4096×4096 像素且边长 ≤ 8192（解码前按文件头判，png / webp / jpeg，解码后再按位图实际宽高判一次；gif 不收）、
//       整条记录的 data URL 加起来 ≤ 1600 万字、pet.json ≤ 256 KB。超了整包拒收、说原因、什么都不写。
//     读档：normalizePetRecord 两种 kind 都认（图片包走 cleanImagesRecord，只留 v / id / name / kind / frames / importedAt），坏的整条当没有。
//   ■ 导入（「导入桌宠」的文件框：.juttu-pet.json、zip、单张 png / webp / jpg）
//     zip：有 .juttu-pet.json 的照旧逐个导（格子包）；别的条目按图片包认（planImageZip）：有 pet.json 的文件夹各一只；一个 pet.json 都没有时所有图必须在同一层（顶层或同一个子文件夹），
//       分在几层 = 拒收。__MACOSX/、点开头的文件、不是图的跳过。文件名 → 帧名照酒馆规则（第一个 - 或 . 之前；idle.png / idle-1.png / joy.expressive.png），
//       同名几张：没后缀的最前、数字后缀按数字、别的按字母。动态 webp 只取第一帧（createImageBitmap 的行为）；gif 不收（文件头里的宽高是逻辑屏幕尺寸，能被绕过），按"不是图"跳过、计入导入提示里的「跳过 N 个」。
//       没有 idle：读取时 idle 指向 neutral（酒馆立绘包的平常表情），再没有就指向第一个帧名（同一个数组，不多存），导入提示里说一声。
//       名字：pet.json 的 name → 多只导出包里那只的文件夹名 → zip 文件名。id：pet.json 的 id → 名字；清洗后是空的（中文名）= u-pet（撞了 -2、-3）。
//     单张图 = 一张格子图：弹框（dialog.js，data-fk pet-sheet-dialog）——名字 pet-sheet-name、几行 pet-sheet-rows / 几列 pet-sheet-cols（各 1–8，按宽高比先猜：格子尽量方、4–8 格、平手偏 6 格）、
//       预览画布 pet-sheet-preview（图 + 切分线 + 编号）、每格一个下拉框 pet-sheet-pick:<格子序号>（「不用这一格」+ 约定帧名；同一动作选多格 = 多帧，按格子顺序）、
//       提示行 pet-sheet-msg、按钮 pet-sheet-cancel / pet-sheet-ok。「确定」只在名字不空、行列合格、至少一格 idle 时可点。取消 = 什么都不写。
//       等分切（边界取整，不漏不重叠）；整张图四角都透明（透明底）时每格裁掉透明边，再放进一样大的画布（= 各格外框里最宽 × 最高；水平居中、贴底），
//       不透明底的原样切；用到的格子有全透明的 = 拒收。
//     每张（zip 里的、切出来的）：长边缩到 ≤ 256（不放大；原样大小时不插值），编成 webp（编不了退 png）→ buildImagesPet → storePet（判重 / 起 id / 同 id 同名问覆盖 / 写存储，和格子包同一条路）。
//     导入成功一只（单个 .juttu-pet.json / 只有一只的 zip / 格子图）后，文件里带的语录写进 pettalk，再弹选卡框（见下）；一个 zip 进了好几只时不问。
//   ■ 给已有的图片桌宠加帧 / 删帧（导入的图片包才有；格子包、狐狸没有。第五步起在格子菜单「编辑」的弹框里，不再铺在样式页当前那只下面）
//     区块 div.pet-frames[data-fk="pet-frames"]：每个动作一块 pet-frames-chip:<帧名>（data-count = 帧数，第一张缩略图 + 「名字 ×N」）+ 删除 pet-frames-del:<帧名>（idle 没有）；
//       「添加图片」pet-frames-add + 隐藏文件框 pet-frames-file（收单张图和 zip）。
//     单张图：同一个格子图弹框，标题「给「名字」添加图片」，不问名字、不要求 idle（至少用一格），多一个勾选「替换这些动作原有的帧」pet-sheet-replace（默认不勾）。
//     zip：散图按文件名认动作，弹一次确认 pet-add-dialog（勾选 pet-add-replace，按钮 pet-add-cancel / pet-add-ok）。
//     并（pet-images.js mergeImageFrames）：默认接在那个动作已有帧的后面；勾了替换 = 这次出现的动作先清空再放新的；并完整包重过上限（张数、总字数、每张图），超了整次不写、说原因。
//       读-改-写一个事务（store.transact pet:<id>）。不弹选卡框、不发任何请求。当前那只被改了 → restartPet。
//     删动作（dropFrameName）：确认一次（st-confirm）；idle 不能删；只剩一个动作也不能删。
//     追加 / 删帧后内容变了，指纹跟着变：恢复旧备份时备份里那只和本机这只"同 id、内容不同"→ 照原规矩换新 id 另存一只（本机这只不动）。
//   ■ 导出：图片包 = 「<名字>.zip」= 散图（一个名字一张 = <名字>.webp；几张 = <名字>-1.webp、-2……；png 同理）+ pet.json
//       { format: 'smalltalk-pet', version: 1, kind: 'images', exportedAt, id（去掉 u-）, name, lines? }。再导入认 pet.json。
//     格子包 / 狐狸的 .juttu-pet.json 照旧，只多一个可选字段 lines（语录；导入时带进来）。几只一起导出 = 一个 zip：格子包是顶层 .juttu-pet.json，图片包各一个文件夹（里面有 pet.json）。
//     绑定的卡不导出。
//   ■ 读取接口（src/pet-pack.js；第四步引擎已经接上：pet.js frameSource 在 petFrames 上面解码 / 画图，currentPetData 两种 kind 都给——下面说 currentPetPack 只给格子包的那几句作废）
//     packFromRecord(rec)（pet-store-format.js）→ PetPack（格子）| PetImagesPack | null
//     PetImagesPack = { id, name, kind: 'images', w, h（idle 第一张）, frames: Record<帧名, PetImage[]> }（frames.idle 一定有，见上面的退回规则）
//     petFrames(pack, name) → PetFrame[] = [{ name, w, h, src? }]：图片包 = 那个名字的几张（带 src）；格子包 = 有这个名字就一帧，
//       没有但有 名字1…名字9（狐狸的 sleep1 / sleep2）就是这几帧（没有 src，照旧 petFrameRgba(pack, frame.name) 画）。没有 = []（不退回 idle，退不退由引擎定）。
//     petHasAnyFrame(pack, name) = petFrames(...).length > 0。原来的 hasPetFrame / petFrame / petFrameRgba 只对格子包，照旧。
//     pet-prefs.js：currentPetData() → 当前那只的包（两种 kind）| null；currentPetPack() 仍只给格子包——选的是图片包时返回 null、不动偏好（console.info 一行），
//       所以引擎接上之前选中图片包 = 页面上暂时没有桌宠、不报错（pet.js loadPack 拿到 null 就不建元素）。引擎接图片包时改调 currentPetData()。
//
//   ■ 语录（IndexedDB pettalk:<桌宠 id>，src/pet-talk.js；自带狐狸的是 pettalk:fox）
//     PetTalk = { v: 1, id: 'fox' | 'u-…', card?: 绑定的角色卡 id, lines: [{ text, when? }] }
//     when ∈ PET_TALK_WHENS：idle（平时，不写这个字段）、pet（被摸）、eat、sleep（犯困）、wake（睡醒）、news（来消息）、music（听歌）、water（提醒喝水）、love（表白 / 撒娇）。
//     喝水提醒不单独做功能：就是 when 'water' 的那几句（引擎按页面可见的累计时间每满一小时抽一句，见第四步那一节）。
//     上限 PET_TALK_LIMITS：一句 ≤ 40 字（提示词里要模型写 ≤ 20 字）、一只 ≤ 200 句、逐字重复的只留一句。语录空了又没绑卡 = 删掉这条记录。卡不在了 = 当没绑（写台词时提示）。
//     单独一种键（不放进桌宠记录）：图片包记录有几 MB，改一句不该整条重写；狐狸本来就没有记录。删桌宠时一起删。
//   ■ 写台词的请求（pet-talk-ui.js writePetLines；只在用户点了才发，不是自动请求）
//     触发：① 导入一只成功后弹框 pet-card-dialog「要让哪张角色卡给它写台词吗？」（卡照 Meetup 顺序和小头像，单选 pet-card-pick:<卡 id>；
//       正文写明「选了会用手机聊天的模型发一次请求，让 TA 写十句。」；「不用」pet-card-none = 不发、语录照旧；「让 TA 写」pet-card-ok = 绑定 + 发一次）；没有卡 = 不弹。
//       ② 样式页语录栏「让 TA 再写十句」pet-talk-more（没绑卡时先弹选卡）。同一时间只发一个。
//     不发（提示原因）：没绑卡 / 卡不在了、phoneWriteBlocked（只读 / 停止保存 / 正在恢复）、phoneBusyReason（手机或 RP 正忙、有消息排队）、phoneModelProblem（手机模型没配好、接口列表没读回来、保险箱跳过）。
//     发：手机的模型（phoneModelRef）、llm.js generate、usageLog false、params {temperature 0.9, max_tokens 1200}；claimPhone 占住手机、挂 AUTO_TIMEOUT_MS（3 分钟）总超时。
//     材料（petTalkMessages）：卡的名字、描述（截 2400 字）、性格（截 800 字），过 macros.js substitute（{{char}} / {{user}}）；用户称呼 = 手机资料（phonePersona(profile).name，没填是「对方」）；
//       不带世界书、不带聊天记录。「再写」时附上已有的最后 60 句让它别重复。
//     回复（parsePetTalkReply）：去思维链；一行一句「场合|台词」（| 或 ｜；场合认英文词和中文名）；行首编号 / 列表符号、首尾引号、括号段、*动作* 去掉；认不出的场合归平时；
//       有任何一行带分隔符时不带的行当说明丢掉，一行都不带时每行都当平时的台词；最多看 40 行；截到 40 字。追加时逐字重复的不加。
//       回复里的任何手机隐藏标记都不执行（只当台词解析）。失败（报错 / 超时 / 一句没认出来）不重试、不写；结果用提示条说。
//   ■ 语录栏（div.pet-talk[data-fk="pet-talk"]；第五步起在格子菜单「编辑」的弹框里，哪只的菜单就是哪只的，不再跟着"当前选了哪只"铺在样式页）
//     头一行：pet-talk-card（「台词：卡名」或「台词」）、pet-talk-bind（绑定角色卡 / 换一张）、pet-talk-unbind（绑了才有）、pet-talk-more。
//     列表 pet-talk-list：每句 pet-talk-row = 场合 pet-talk-when + 文字 pet-talk-text（改完离开就存；清空 = 删）+ 删除 pet-talk-del。添加：pet-talk-new-when + pet-talk-new-text + pet-talk-add（回车也行）。
//     都过手机写闸，读-改-写一个事务（按原文找那一句再改，列表在别处变过就不改）。
//   ■ 备份 / 镜像 / 恢复
//     整体备份顶层 petTalk: PetTalk[]（只带有句子或绑了卡的；没有就没有这个字段）；图片包和格子包一样在 pets 里。
//     恢复：planPetImport 多交一个 idMap（备份里的 id → 本机 id：新加的 = 新 id，判重的 = 本机那只的 id）；语录按它找本机那只（狐狸 = fox，对不上的跳过），
//       在恢复的同一个事务里现读本机那条、取并集（mergePetTalk：本机的句子在前、备份里逐字不同的接后面；本机没绑卡才用备份的绑定，卡 id 按恢复的卡 id 对照表换），读回核对、出错一起撤。
//     镜像：桌宠/<名字>.json（图片包整条记录，图在里面）、桌宠/语录/<桌宠 id>.json。Feedback 不传；酒馆导出不带。
//     恢复摘要（第四步）：summary.petTalkAdded = 实际并进的句数，backup.js summaryText 说「新增 N 句桌宠语录」（只并进了语录时不再说「没有新增任何东西」）。

// ── 补记：桌宠的图片帧、语录和「吃什么」（2026-12-21，第四步；和前面几节桌宠补记冲突的以这里为准）──
//   ■ 取帧接缝（引擎 src/ui/phone/pet/pet.js frameSource(pack) → Promise<FrameSource|null>；名字和数据层的 pet-pack.js petFrames(pack, name) 分开）
//     FrameSource = { kind: 'grid'|'images', w, h（画布位图：格子数 / idle 第一张图的像素）, footRow（idle 第一帧最底下一行不透明像素，位图坐标；图片包按 alpha ≥ 16 算，像素数 ≤ 2^18 才量），
//       faces: 'left'|'right'（素材朝向，格子包一律 left）, pixel: boolean（图片包导入时勾了像素风）,
//       seq(action) → 帧 id[]（动作名本身 → pet-acts.js PET_FRAME_ALIASES 里的别名；都没有 = []，不退 idle）, has(x)（x 是帧 id 或有帧的动作名）,
//       resolve(x) → 帧 id（帧 id 原样；动作名 = 第一帧；都不是 = idle 第一帧）, paint(ctx, id) }
//     帧 id：格子包 = 格子帧名（walk1、sleep2）；图片包 = 一张就是名字本身（joy），几张是 名字1、名字2…（撞了别的名字用 名字_1）。data-pet-frame 写帧 id。
//     图片包的图建桌宠前全部 Image.decode 好（同一张只解一次），换帧只 drawImage；解不开的图当没有，idle 一张都解不开 = 不出桌宠。
//     图片包各帧尺寸不同时：以 idle 为画布，帧按比例缩进去（不放大）、水平居中、贴底。
//     缺帧退路表 PET_FRAME_ALIASES（pet-acts.js，一处定义）：happy ← joy / amusement / love；startled ← surprise；angry ← anger / annoyance；fall ← held；
//       idle ← neutral 由数据层 parseImagesPack 处理（不重复写）；walk / eat 没有就不走 / 不吃；sleep / held / music 没有就画 idle（music 只在有时代替待机）。
//     待机那一串：放歌且有 music = music 的几帧；否则 idle 的几帧 + breath 的几帧，每 PET_MS.breath 换一帧（狐狸 = idle ↔ breath；图片包 idle 多张 = 轮播当呼吸）。
//     sleep / walk / eat 多帧轮播，一帧静止。
//   ■ 显示大小：格子包照旧（格子数整数倍放大到约 64 / 96）。图片包 PET_IMG_SIZE（pet-acts.js）：idle 显示高 窄屏 72 / 宽屏 104px，宽 ≤ 高 × 1.6；
//     放大不到 pixelatedFrom（2）倍的画布挂 .pet-smooth（平滑），否则像素画处理；记录 pixel: true 时一律不平滑，.pet 上挂 .pet-pixel。
//     .pet 上多一个 data-pet-kind = grid | images（测试用）。
//   ■ 图片包记录的两个可选字段（缺省不写；都不算内容：petFingerprint 不看，导入判重 / 备份并集照旧）：
//     faces: 'right'（素材脸朝右；没有 = 朝左）——图片包的「编辑」弹框里（第五步前是样式页当前那只下面）「素材朝向：朝左 / 朝右」单选 pet-faces:left / pet-faces:right，改了就落盘（pet-images-ui.js setPetFaces，事务）、引擎重来；
//     pixel: true（像素风）——只在新导入格子图时的勾选 pet-sheet-pixel 写；勾了缩小用最近邻。
//     两个都进 cleanImagesRecord / parseImagesPack / 导出 pet.json（faces、pixel）/ parsePetManifest（zip 导入认回来）。
//   ■ pet-prefs.js：currentPetData() 两种 kind 都给（引擎 loadPack 用它）；currentPetPack 是它的旧名字（同一个函数）。
//     onPetTalkChange(fn(petId)) → 退订函数；notifyPetTalkChange(petId)：pet-talk-ui.js editPetTalk 写完、恢复备份并进语录后调。
//     引擎重载：换一只（choosePet）、删当前这只、追加 / 删帧、改朝向、覆盖导入当前这只 → restartPet。
//   ■ 手势（用户定的，替换「补记：桌宠」第一节的说法）：点一下 = 摸摸（happy + ♥）；2 秒内 ≥ 4 下 = 生气；睡着时点一下 = 弄醒（wake：startled + ?）；
//     startled 只留给弄醒、来新消息（news）、落地（land）。长按不动 PET_MS.pressMenu（500ms，替换原来的 pressHappy）= 出菜单；按着挪动超过 dragSlop 仍是拎起来（出了菜单再拖 = 菜单收掉）；
//     鼠标右键 / 安卓长按的 contextmenu = 同一个菜单（只在桌宠元素上拦浏览器菜单）。鼠标不按键来回蹭 = 摸摸（不变）。
//   ■ 菜单：手机聊天那个小菜单 chat-ui.js popupMenu（多了第 4 个参数 {fk}），data-fk pet-menu，贴着桌宠（默认右上角，放不下自己挪）；点外面 / Esc / 后退键关（pushLayer）。
//     第一版只有一项「吃什么」pet-menu-food（列表空 = 灰着）。菜单开着时：不走、不吃、不睡、不说话（没人碰的时间从菜单关了重新算）。
//   ■ 「吃什么」掷骰子：符号气泡换成 🎲（data-pet-bubble="dice"，CSS 转 / 抖，减少动态时不转）停 PET_MS.dice（1000，减少动态 diceReduced 400）→ say(菜名)：
//     文字严格就是列表里的那一项（不加任何字），尽量不和上一次一样（pet-food.js rollFood）。纯本地随机，不发请求、不写存储。
//   ■ 「吃什么」的候选菜（新的一类用户数据，data-inventory.js STORE_KEYS.petfood）：IndexedDB 固定键 petfood = { v: 1, items: string[] }，全局一份。
//     没改过 = 没有记录 → 用 pet-food.js PET_FOOD_DEFAULT（24 道，默认不落盘）；编辑后正好等于默认 / 「恢复默认」= 删记录；items 可以是 []（全删了）。
//     清洗 cleanFoodList：去控制字符、合并空白、去首尾空白、一道 ≤ PET_FOOD_LIMITS.itemChars（20）字、逐字重复的只留一道、≤ items（100）道。坏数据读入当没改过。
//     第六步起在每只桌宠的「编辑」弹框里（语录下面；全局一份，哪只的弹框里改都是同一份，标题旁小字 pet-food-note「所有桌宠共用」）div.pet-food[data-fk="pet-food"]：「恢复默认」pet-food-reset（没改过时灰；点了确认一次）、列表 pet-food-list / 每道 pet-food-row = 文字框 pet-food-text（改完离开就存；清空 = 删）+「删除」pet-food-del、
//       添加 pet-food-new-text（第五步改成多行文本框：一行一道，同一行里顿号 / 逗号 / 分号（中英文）隔开的也拆；pet-food.js splitFoodInput / addFoods；
//       去首尾空白、超长截断、空的丢掉、和已有的重复的不加；超过上限加到满为止，提示还有几道没加）+ pet-food-add（回车是换行，只有点「添加」才加）。都过手机写闸、读-改-写一个事务（pet-food-ui.js editPetFood）。
//     备份：顶层 petFood: string[]（只在有记录时）；恢复在同一个事务里现读本机的（没有 = 默认那一份）取并集（mergePetFood：本机的在前、不删本机的、不问），
//       读回核对、出错一起撤；摘要 summary.petFoodAdded →「新增 N 道「吃什么」的菜」。镜像：桌宠/吃什么.json。Feedback 不传；不发给模型。
//   ■ 说话（引擎只读：store.get(pettalk:<这只的 id>) + pet-talk.js normalizePetTalk；不发请求、不写存储；没有语录 = 只冒符号气泡）。概率 / 间隔都在 PET_MS：
//     idle（含没写 when 的）：自己待着（idle / walk）时每 talkMin–talkMax（2–5 分钟）一次机会，talkChance 0.5 说一句；同一次机会里 loveChance 0.06 改说 love；放歌时 musicIdleShare 0.5 改说 music。
//     pet：被摸时 petTalkChance 0.35；eat：开吃 eatTalkChance 0.6；sleep：入睡那一下 sleepTalkChance 0.5（回到前台接着睡不算）；wake：被弄醒 wakeTalkChance 0.5；
//     news：Chat 新未读 newsTalkChance 0.6；music：开始放歌那一下 musicTalkChance 0.7。这些事件触发的两句之间至少隔 talkGap（30 秒）。
//     water：页面可见的累计时间每满 waterEvery（3600000）说一句（只在内存计时，刷新归零；页面不可见不计；到点时说不了——没显示 / 被拎着——就记着，能说时补一句；没有 water 句就不提醒）。
//     抽句：同一场合里随机、不和这个场合上一次同一句；场合没有句子就不说（不拿别的场合顶）。被拎起 / 下落 / 生气 / 菜单开着 / 骰子在转 / 不显示 / 页面隐藏时不说，也不计待机机会。
//     prefers-reduced-motion 不影响说话。句子用 say()，超长按 sayMaxChars 截。
//   测试开关（cookie，真实用户没有）：smalltalk_test_pet_talk=1（事件触发必说、不守 talkGap）、smalltalk_test_pet_talkidle=1（待机机会 0.8–1.2 秒一次、必说、不抽 love）、
//     smalltalk_test_pet_water=1（喝水 3 秒一次）。
//   ■ 格子图 / 散图导入时去掉纯色背景（用户的真实素材：AI 按「#00FF00 底」出的图是不太准的不透明绿底）：
//     纯函数 pet-images.js cornerKey(rgba, w, h)（四角 3×3 都几乎不透明、四角颜色两两差 ≤ PET_KEY_LIMITS.cornerSpread 60 → 整体中位数颜色，否则 null）、
//       keyOutPixels(rgba, w, h, key, tol)（从四条边上接近底色的像素往里四邻接连通填充 → 全透明；紧贴的一圈按距离半透明（tol 到 tol × 1.8）并把底色最强的通道压到不超过另两个 = 去溢色；返回去掉的像素数）。
//     格子图弹框：cornerKey 不为空时多一行「去掉背景色」pet-sheet-key（默认勾）+ 容差滑块 pet-sheet-key-tol（20–180，默认 80），预览（缩小的图上算）实时显示抠完的样子、底下垫棋盘格（.pet-sheet-keyed）；
//       四角透明 / 花底 = 这一行不出现。导入时先把整张图缩到每格长边 ≤ workSide（512），每格从自己的边往里抠，再走「裁透明边 → 贴底居中」那条路。
//       新导入时多一个「像素风（缩放时不模糊）」pet-sheet-pixel（默认不勾；追加时不问，照那只原来的设置）。
//     zip 散图：有任意一张是不透明纯色底时，导入前弹 pet-zip-dialog（勾选 pet-zip-key 默认勾，按钮 pet-zip-cancel / pet-zip-ok，取消 = 这只不导）；
//       给已有的桌宠追加 zip 时同一个勾选放进 pet-add-dialog。散图整张是一帧、抠完不裁边（几张原本一样大，裁了脚对不齐）；抠完一个像素不剩的那张不抠。
// ── 补记：桌宠扒墙（2026-12-21，第六步；和前面几节桌宠补记冲突的以这里为准）──
//   帧：约定帧 climb（格子包 climb1 / climb2，进 pet-pack.js PET_FRAME_NAMES；图片包动作名 climb，进 pet-images.js PET_IMAGE_FRAME_NAMES / 格子图下拉「扒墙」）。
//     素材约定：climb 画的是"扒在自己左手边的墙上"（和默认朝左一致；图片包 faces:'right' 时反过来 = 扒右手边）；扒另一边的墙时画布水平翻转（.pet-flip，规矩同走路）。
//     两帧 = 上下爬时交替，一帧 = 静止。包里没有 climb = 完全没有扒墙（照旧往下掉）；PET_FRAME_ALIASES 不给它配别名。自带狐狸画了 climb1 / climb2（临时画稿）。
//   墙（pet-ledges.js WALLS / listWalls / wallNow / pickWall；只读几何）= 一条竖线 {kind, side, x, top, bottom, el, def, which?}，
//     side = 墙在桌宠的哪一边（'left'：桌宠 left = x；'right'：桌宠 right = x）；top–bottom = 桌宠中心能待的上下端。kind：
//       screen  活动范围（#phone 矩形，同 pet.js range()）内侧的左右两边（手机开着、过了锁屏）；
//       frame   范围是整个窗口（宽屏勾了 RP）且手机开着时，手机壳外侧的左右两边（桌宠贴在壳外面）；
//       window  范围是整个窗口时窗口的左右两边；
//       tile    桌面图标方板 .ph-tile-plate 的左右两侧面（和沿 tile 同一批元素）；被拎起 .ph-desk-lifted / 桌面 .ph-desk-dragging / 没了 / 藏了 = 不在。
//     聊天气泡、图片、输入框、面板没有侧面（用户定的，先不做）。
//   扒上去：只在松手那一刻（和刷新后核对脚下 scheduleSettle）判断，下落途中不抓墙：脚下 snapReach 以内有沿 → 站着（沿优先）；否则桌宠左边 / 右边离某面墙 ≤ PET_MS.wallReach（24）
//     且中心 y 在墙上下端各放宽 h/4 以内 → 贴上去（取最近的那面；身体侧边对齐墙面，中心夹在墙的上下端里）；都没有 → 往下掉。
//   对外：data-pet-state="climb"；data-pet-ledge="wall-screen" | "wall-frame" | "wall-window" | "wall-tile"；data-pet-wall="left" | "right"（不扒时没有这个属性）。
//   扒着：不走、不吃、不换 music 帧、不睡；隔 climbMin–climbMax 有 climbChance 的机会上下爬 climbDistMin–climbDistMax 像素（climbSpeed 像素 / 秒，每 climbFrame 一步，.pet-climb 给 top 线性过渡）；
//     图标侧面往上爬到顶端 = 翻上去站在方板顶上靠这一侧的地方（变成沿 tile）；往下爬脚碰到下面的沿 / 地面 = 落地站好；屏幕 / 壳 / 窗口的墙到头掉头。
//     prefers-reduced-motion：能扒，不爬。待机说话照常（talkTick 认 climb）；可以点（摸摸，放完回到扒着）、长按出菜单、拎走。
//   松手（往下掉，现成的 fall）：扒够 clingMin–clingMax（20–60 秒，扒上去那一刻抽）、墙没了 / 被藏了 / 图标被拎起 / 桌面进入拖动、该睡了（先掉下去站稳，落地后照常按没人碰的时间睡）。
//     屏幕的墙在手机里换应用（含聊天室切走）不算没了；手机收起 / 回锁屏 = 屏幕和壳的墙都没了。图标挪位置时跟着挪（同站在沿上的跟随：MutationObserver / ResizeObserver）。
//   位置记忆：扒着时照常记比例；刷新后按记下的位置摆好，核对时先找沿、再找墙（还贴着就接着扒）、都没有就掉。
//   测试开关 cookie：smalltalk_test_pet_climb=1（扒着时 0.3–0.5 秒一次、必爬）、smalltalk_test_pet_letgo=1（扒 2.5 秒就松手）。
// ── 补记：桌宠第七步——一次导一只、多图格子图、新的自带狐狸、缩小、几个新帧（2026-12-21；和前面几节桌宠补记冲突的以这里为准）──
//   ■ 导入（pet-pack-ui.js importPetFiles；「导入桌宠」的文件框 pet-file 可多选）：一次只导一只——
//     一张或几张图片（png / webp / jpg）= 一只新桌宠，进多图格子图弹框（pet-images-ui.js importSheetFiles）；一个 zip = 一只（一个 .juttu-pet.json，或一包散图，可带 pet.json）；
//     一个 .juttu-pet.json = 一只格子包。装着好几只的 zip（几个 .juttu-pet.json / 几个带 pet.json 的文件夹 / 两种都有）拒收「一次只能导入一只（这个 zip 里有 N 只）」；
//     混着选（图片 + zip、几个 zip、几个 json）拒收（PET_ONE_AT_A_TIME）。都不写任何东西。原来"一个 zip 导好几只"的代码删了；导出本来就一次一只。
//   ■ 多图格子图弹框（pet-sheet-dialog，pet-images-ui.js askSheets；「编辑」里的「添加图片」pet-frames-file 同样可多选、走同一个弹框，不问名字、不要求 idle、带「替换」）：
//     名字 pet-sheet-name（新导入才有）；几张图时「上一张」pet-sheet-prev /「第 i / n 张」pet-sheet-page /「下一张」pet-sheet-next，
//     行列 pet-sheet-rows / pet-sheet-cols、预览 pet-sheet-preview、每格动作 pet-sheet-pick:<i> 都是当前这张的；
//     「去掉背景色」pet-sheet-key + 容差 pet-sheet-key-tol、「像素风」pet-sheet-pixel 对整只统一（去背景按每张图各自四角的颜色）。全部图里至少一格是 idle 才能确定（新导入）。
//     切出来的格子一律裁掉透明边后水平居中、贴底（alignBoxes；没有别的对齐方式，用户定的；带小符号的格子外框被撑歪会让身体偏一点，靠出图提示词不画符号解决）。
//   ■ 抠背景（keyOutPixels）多一条：不和边缘连通、但和底色距离 ≤ tol × PET_KEY_LIMITS.pocket（0.75）的像素（被角色围住的小块背景，如胳膊和身子之间）也去掉。
//   ■ zip 里的散图本来就是不超过 PET_IMG_SIDE 的 png / webp、又不抠背景时：原样收（data URL = 原字节），不重新编码——导出再导入逐字节一样，判得出「已经有了」。
//   ■ 新约定帧（两种包都认；格子包 news / wake / fidget1 / fidget2 进 PET_FRAME_NAMES，图片包 news / wake / fidget 进 PET_IMAGE_FRAME_NAMES 和下拉）：
//     news = 来新未读时（PET_ACTS.news 第一段），没有按别名画 startled；wake = 被弄醒时，没有画 startled；
//     fidget = 待着时偶尔的小动作（和摆尾 / 抖耳同一个时机，可多帧，每帧 PET_MS.fidget 700ms），没有就不做。
//     没有 angry 帧时生气：照冒 💢，身体按别名画 startled（再没有 idle）。测试开关 cookie smalltalk_test_pet_fidget=1（0.4–0.7 秒一次小动作）。
//   ■ 走路只有一帧（AI 出的图常这样）：走的时候桌宠元素挂 .pet-bob，画布随步频上下颠（CSS translate，两步一个来回）；减少动态不颠（本来也不走）。
//   ■ 整体缩到原来的 2/3：格子包 SIZE_NARROW / SIZE_WIDE 43 / 64（原 64 / 96，仍按格子数取整数倍）；图片包 PET_IMG_SIZE 48 / 69（原 72 / 104）；
//     跟着缩的距离：snapReach 20（原 28）、wallReach 16（原 24）、walkSpeed 20 / walkDist 16–64、climbSpeed 10 / climbDist 11–40。
//   ■ 自带的狐狸换成图片包：pets/fox.json 是清单 {format, version, id: 'fox', name: '小狐狸', kind: 'images', frames: {帧名: [{file: 'fox/<名>.png', w, h}]}}，
//     帧是 pets/fox/*.png（129×140，共 12 帧：idle walk sleep eat happy held fall startled music news wake fidget；没有 climb / angry / blink，walk 只有一帧），
//     约 260 KB；整个 pets/ 进打包白名单和离线缓存（pack-common.mjs PAGE_DIRS）。pet-prefs.js builtinPetRaw 取清单后逐个取图换成 data URL（file 只认 <目录>/<名>.png|webp）。
//     读法 pet-store-format.js parseBuiltinPet(raw) → {pet（判重 / 导出用）, pack（引擎 / 预览用）}，两种 kind 都认。导出自带狐狸 = 图片包 zip（pet.json 的 id 是 fox）；
//     再导回来判为「已经有了」。smalltalk.pet = 'fox' 的老用户照常是它；pettalk:fox 不受影响。旧的字符格子狐狸挪成测试夹具 test/fixtures/pet-fox-grid.json。
//     这只没有 climb 帧：自带狐狸暂时不会扒墙（扒墙的测试改用夹具格子包）。

// ── 补记：桌宠第八步——照 Shimeji 补的一批行为（2026-12-21；和前面几节桌宠补记冲突的以这里为准）──
//   全部是本地动画：不发请求、不写存储（只照旧写 smalltalk.petPos 位置）、不改桌面 / 聊天模块的文件。时长 / 速度 / 概率都在 pet-acts.js PET_MS（各带注释）。
//   ■ 吃的时机 PET_MS.eatAfter 180000 → 60000（没人碰 1 分钟）。能吃的仍是桌面图标（tile）和聊天气泡（bubble）。
//   ■ 新约定帧（格子包进 PET_FRAME_NAMES：run1 run2 creep1 creep2 sit dangle1 dangle2 ceiling1 ceiling2 jump thrown struggle trip；
//     图片包进 PET_IMAGE_FRAME_NAMES 和格子图弹框的下拉：run creep sit dangle ceiling jump thrown struggle trip，中文标签在 PET_FRAME_LABELS）。
//     缺帧时（PET_FRAME_ALIASES，以及引擎里的判断 FR.own = 包里自己有、不算别名）：
//       run → walk；dangle → sit（再没有就不晃腿）；jump / thrown / struggle → fall → held（再没有 idle）；
//       creep、sit 没有 = 没有这个行为；ceiling 没有 → 把 climb 帧转 90° 画（.pet-ceil-rot），climb 也没有 = 不挂顶；trip 没有 = 照常落地（land）。
//   ■ 跑 / 匍匐爬：走路的每一段开头定步态（data-pet-gait = walk | run | creep，走完摘掉）：runChance 跑（runSpeed、runFrame、更长 runDist）、
//     包里有 creep 时 creepChance 匍匐爬（约走路的一半速度）。
//   ■ 坐（data-pet-state 'sit'，要有 sit 帧）：走完一段 sitChance 坐下，坐 sitMin–sitMax 再站起；坐着能摸 / 出菜单 / 说话；该睡了直接从坐着睡。
//     晃腿（'dangle'，data-pet-dangle = 'left' | 'right'）：走到一条沿（图标 / 小面板 / 气泡 / 图片 / 输入框；地面不算）的一头、那一头不是活动范围的边时，
//     dangleChance 坐在端点、身体往外探出 dangleOut（1/3 身宽），dangle 帧轮着画（dangleFrame）；晃 dangleMin–dangleMax 后挪回沿上站好；沿没了照旧掉。
//   ■ 顶边（data-pet-state 'ceiling'，data-pet-ledge 'ceiling-screen' | 'ceiling-window'）：顶 = 活动范围的上边（手机屏幕上边；宽屏勾了 RP、在壳外时是窗口上边；
//     pet-ledges.js listCeilings / ceilingNow / pickCeiling）。上去：扒着屏幕 / 窗口侧边爬到顶时 hangFromClimb 翻上去（头朝离开那面墙的方向）；
//     或者松手时脚下没沿、身侧没墙、头顶离顶边 ≤ wallReach（刷新后按记下的位置同样重新判断）。挂着偶尔（hangMoveChance，间隔同扒墙）沿顶边左右爬、到角掉头，
//     脸朝爬的方向；挂 hangMin–hangMax 后松手掉下来；能摸（只冒 ♥，不换姿势——挂着时所有一次性反应都只冒小气泡）、出菜单、拎下来、说话；不吃、不睡（该睡了先掉下来）。
//     转着画 climb 时：素材朝左的包顺时针 90°，往左爬再上下翻（.pet-ceil-flip）；素材朝右的包逆时针（.pet-ceil-ccw）。
//   ■ 摔一跤：这次往下掉的距离 > tripFall 且有 trip 帧 → 落地画 trip（PET_ACTS.trip，data-pet-state 'trip'），否则照旧 land。
//   ■ 跳（'jump'，data-pet-jump = 目标的种类，测试用）：待着到了"走一段"的时间点，jumpChance 跳到附近另一条沿 / 一面墙（有 climb 才算墙）：
//     水平 ≤ jumpMaxX、往上 ≤ jumpMaxUp、往下 ≤ jumpMaxDown、落点在活动范围里；抛物线（比高的那端再高 jumpArc），jumpMs，rAF 按时间算；
//     途中目标没了 → 普通下落；被按住 = 拎起。rAF 只在飞的这一段跑。
//   ■ 拎着跟着手甩：画布的行内 rotate（单独的属性，不碰 transform / scale），支点头顶；想歪的角度 = 手的水平速度 × swingGain、和手的方向相反、
//     最多 ±swingMax（25°），弹簧 swingSpring + 阻尼 swingDamp 回摆，手不动时衰减成 ±swaySmall 的小摇晃（周期 swayPeriod）。rAF 只在拎着时跑；松手摘掉行内 rotate。
//     第七步 CSS 的 pet-held-sway 删了。
//   ■ 挣扎逃脱：连续被拎 escapeMin–escapeMax → 'struggle'（画 struggle + .pet-struggle 快速小抖）struggle 毫秒 → 挣脱：放掉指针捕获、结束这次拖动
//     （之后这根手指 / 鼠标再动、再松开都不管它），按松手处理（吸附 / 扒墙 / 挂顶 / 掉；不算扔）。
//   ■ 被扔出去（'thrown'）：真松手（pointerup）时，松手前 throwSample 毫秒里手的平均速度 > throwMin → 带着这个速度飞（上限 throwMax），重力 throwGravity，
//     不反弹（2026-12-21 改，用户定的"碰到哪就挂在哪"）：身体侧边沿运动方向穿过一面墙（WALLS 和屏幕 / 壳外 / 窗口左右边）且中心在墙的上下范围里 →
//     有 climb 帧当场扒住，没有就停在墙线上直着往下掉（fall）；头顶碰到顶边 → 能挂顶就当场挂上，不能就往下掉；
//     往下运动时脚从上往下穿过一条沿就落在上面（地面也算），落地走 land / trip；
//     超过 throwMaxMs 转普通下落；半空被按住 = 拎起；不够快 = 和以前一样。
//   ■ 墙多了三种：桌面小面板（panel）、消息图片（image）、聊天气泡（bubble）的左右侧面（pet-ledges.js WALLS，规矩同图标侧面；气泡 / 图片要整个侧面露在聊天区里、
//     滚出去 = 不在；聊天室重画后按消息 id 找回（cling 上多记 key）；扒着时跟着聊天区滚动）。输入框不做侧面。从这些侧面往上爬到顶 = 翻上去站着（同图标）。
//   ■ 搬图标：做过一版，用户说不要，整个删了（没有 carry 帧名 / 常量 / 测试开关）；到了吃的时机就只吃。
//   ■ 减少动态（prefers-reduced-motion）：跑 / 爬 / 坐 / 晃腿 / 跳 / 沿顶爬 / 爬到顶翻上去都不做（本来就不自己走）；松手照样能挂顶（静止挂着）；
//     摔一跤照画 trip 帧（没有弹的动画）；拎着不甩；挣脱照样发生（不抖）；不扔（甩着松手照常往下掉）。
//   ■ 测试开关 cookie（pet.js testOn；真实用户的浏览器里没有）：smalltalk_test_pet_run / _creep / _sit（坐 1.2 秒）/ _dangle（晃 1.5 秒）/
//     _ceil（沿顶爬 0.3–0.5 秒一次、挂 2.5 秒；扒屏幕侧边时一律往上爬、到顶必挂）/ _jump / _escape（拎 1.2 秒挣扎、0.6 秒挣脱）——
//     打开 = 一到时机就做、不抽概率；_nothrow 关掉"扔"（CDP 的拖动几步瞬间挪完，出手速度很大）。走路 / 扒墙 / 吃的老开关开着时，上面这些不随机出现。

// ── 补记：标准格子图和 Shimeji 素材（2026-12-21；和前面几节桌宠补记冲突的以这里为准）──
//   ■ 标准格子图（pet-images.js PET_SHEET_PRESETS，用户拿固定的提示词让 AI 出图，每张 3 列 2 行，从左到右、从上到下）：
//     2026-12-22 最终安排（用户确认，取代之前各版；原则：会连着播的几格必须在同一张图里，跨图出的帧容易对不上）：
//       base「待机」（必选）：idle、blink、fidget、fidget、sleep、sleep（小动作 = 抬 / 放；两格睡觉交替 = 呼吸）
//       move「移动」：walk、walk、walk、climb、climb、jump
//       react「反应」：happy、held、fall、startled、angry、wake
//       play「互动」：eat、eat、gnaw、gnaw、music、news（2026-12-22 夜：吃自己的食物两格、啃脚下的东西两格）
//       extra「进阶」：sit、back、dangle、dangle、creep、creep（trip、struggle、thrown 不在标准图里了，帧名和退路保留）
//     没有 1×2 / 1×3 的「小动作」预设了，也不再按宽高比自动认预设（之前 2:1 → 小动作那条删了）。
//     引擎：sleep 两帧按 PET_MS.sleepFrame 交替（呼吸，两种包都一样）；fidget 正好两帧时播 抬、放、抬、放（pet.js idleTick），播完回待着。
//     sit 有多帧（格子包 sit1 / sit2、图片包 sit 几张）= 几种坐姿：每次坐下随机挑一帧、尽量别和上次同一帧，坐着期间一直是它、不轮播；
//     只有一帧照旧（标准图里只有一格 sit，多帧要自己选格子或补图）。creep 只有一帧时照样匍匐爬、匀速挪、不加走路那种颠动。
//     多图切分弹框（导入和「添加图片」共用）每张图在行列旁边有「这是哪一张」pet-sheet-preset（待机 / 移动 / 反应 / 互动 / 进阶 / 自己选，值 = id 或 ''）：
//     选标准图 = 行列 2×3、六格的动作按表填好（格子的下拉照旧能改，改某一格不影响别的格，也不把预设变成「自己选」）；
//     自己选 = 格子清回未选（第一张新导入时第一格照旧默认 idle）、行列自己填。
//     默认值 defaultSheetPresets(n, have?)：新导入第 1–5 张依次 待机 / 移动 / 反应 / 互动 / 进阶，第 6 张起自己选；
//     「添加图片」= 表里第一个"这只还没有它的首个动作"的预设起顺着往下排，都有了 = 自己选。
//   ■ Shimeji-ee 素材（pet-images.js PET_SHIMEJI_MAP / shimejiNumber / planShimeji；导入 pet-images-ui.js importShimeji，入口 pet-pack-ui.js importPetFiles / importZip）：
//     一批图（多选的图片，或一个 zip 里所有的图——可在子文件夹里，别的不是图的文件不管）文件名全是 shime<数字>.png|webp 时，
//     不弹切分 / 去背景框，按固定表直接导成一只图片桌宠（导完照常问选卡写台词）：
//       idle 1｜walk 1 2 1 3｜fall 4｜held 5｜struggle 5 6｜sit 11｜climb 12 13 14｜trip 19 18 20｜creep 20 21｜sleep 21｜jump 22｜
//       ceiling 23 24 25｜fidget 26 15 27 16 28 17 29｜dangle 31 32 31 33（其余编号不用）。
//     缺的编号就少那一帧 / 那个动作；没有 shime1 = 拒收「…没有 shime1.png…」；混着别的命名 = 不走这条路（照旧弹框）。
//     图不裁边、不居中、不抠背景：不超过 PET_IMG_SIDE 的 png / webp 原字节收，大的只缩小；同一张图被几个动作用到各存一份（记录形状不变）；faces 默认朝左。
//     名字：zip 里图所在的子文件夹名 → zip 文件名；多选的图片取不到文件夹名 = 「桌宠」。

// ── 补记：桌宠头顶会动的小气泡（2026-12-21）──
//   pet-acts.js PET_BUBBLE_FX：这几种小气泡画成几个会飘的文字符号（.pet-bubble.pet-fx 里的 .pet-fx-i，动画在 phone.css），不用彩色 emoji：
//     zzz（睡觉，循环）三个 z 往斜上方飘、由小变大变淡；note（放歌且自己待着时一直有，循环；取代原来按概率偶尔冒一个 ♪，常量 noteChance 删了）两三个 ♪ ♫ 从两侧往上飘、左右摆；
//     flower（开心 = 摸摸 / 吃饱，一次性）四朵 ✿ 转着向外散开淡出；heart（只给表白：说 love 场合的语录时和那句话一起出，一次性 PET_MS.loveHearts）几颗 ♥ 往上飘。
//   开心原来的 'heart' 改成 'flower'（data-pet-bubble 取值：zzz / note / flower / heart / ! / ? / wait / anger / dice）。说话时符号小气泡照旧让路，只有表白的 ♥ 例外（挪到身体侧面）。
//   位置：扒在右边墙上放左边、挂在顶上放脚下；画布翻转时符号不翻（兄弟元素）。prefers-reduced-motion：不挂 .pet-fx，照旧一个静止的符号（zzz / ♪ / ✿ / ♥）。
//   测试开关 smalltalk_test_pet_love=1：待机说话的机会一律说表白（配合 _talkidle）。

// ── 补记：桌宠点穿、大小、下落、退路、预览图用到才取（2026-12-22；和前面几节桌宠补记冲突的以这里为准）──
//   ■ 透明处点穿：.pet 本身 pointer-events: none，只有画布接；画布 clip-path: var(--pet-hit)，pet.js updateHit 按当前这一帧的 alpha（≥ 16，和量脚底一样）
//     在长边最多 48 格的格子上记"哪格有身体"，每行连着的格子拼一个矩形、四周外扩 3px，写成 path()（按帧量一次、按"帧 + 显示大小"缓存，pointermove 里不算）。
//     轮廓外的按下完全不归桌宠（下面的元素照常收到 click / 滚动 / 长按）；画布的翻转、挂顶旋转、拎着甩都一起作用在这个范围上；蹭、光标 grab、右键 / 长按菜单也只在身体上。
//     小气泡、说话气泡 pointer-events: none（原来就是）。
//   ■ 每只的大小：localStorage smalltalk.petScale = {桌宠id: 0.5–2，步长 0.1}（pet-prefs.js petScaleOf / setPetScale / dropPetScale；100% 不写，全默认删键，坏数据当没设；
//     不进备份 / 镜像，data-inventory.js 登记）。「编辑桌宠」弹框「大小」滑杆 pet-scale（50–200，步长 10）+ pet-scale-value；拖的时候当场生效。删桌宠时删那一项。
//     引擎：显示尺寸 × 倍数（格子包不再保证整数倍，照旧 pixelated）；贴沿 / 扒墙的够得着距离、走 / 跑 / 爬 / 沿顶爬 / 跳的速度和距离、下落速度都 × 倍数（pet.js px）；
//     改了大小后按新尺寸重新贴到原来那条沿 / 墙 / 顶边上；点击范围按新尺寸重拼。
//   ■ 下落：rAF 按时间算——从静止以 PET_MS.fallAccel（0.0026 px/ms²）加速，约 170ms 到终端速度 fallMaxSpeed（0.45 px/ms = 450px/s），之后匀速落到目标；
//     没有总时长上限（只留保险 fallSafetyMs 20 秒）。fall 有好几帧时每 fallFrame（160ms）换一帧，只有一帧定住。.pet-fall 只是个标记（不再有 CSS 过渡）。
//     被扔出去时往下的速度也不超过 fallMaxSpeed。减少动态 / 页面不可见：直接到位（照旧）。原来的 fallPer100 / fallMin / fallMax 删了。
//   ■ 退路（PET_FRAME_ALIASES，只查一层，互相借不会绕圈）：fall → struggle → held → idle；struggle → fall → held；jump / thrown → fall → struggle → held；
//     eat → happy → idle（没有 eat 帧也照样把脚下的图标 / 气泡吃掉）；walk 没有退路（没有 walk 就不走；只有一帧照旧颠着走）。
//   ■ 样式页「桌宠」一栏用到才列：打开 Settings 会建一遍样式页，但 pet-settings.js 等这一栏真的有了盒子（样式页显示出来，ResizeObserver）才 listPets
//     （才取自带狐狸的预览图 pets/fox.json + 12 张图）。选「无」又没进样式页 = 一次都不取；选了狐狸的引擎照常在启动后取。
//   ■ 格子图按身体对齐（pet-images.js PET_ALIGN / bestBodyShift / shiftedLayout，pet-images-ui.js bodyAlign）：切格子、裁透明边、居中贴底之后，
//     以 idle 为基准（这一批里的 idle；「添加图片」没带 idle 时用这只已有的 idle，按引擎的画法比），别的帧只做水平平移搜索（±30% 帧宽，
//     轮廓先缩到长边 64 粗找、再在长边 256 上细找），取交并比最大的位置；最佳 ≥ 0.4 且比居中高 ≥ 0.05 才挪，不然保持居中（睡觉 / 走路 / 被拎起这类不挪）。
//     竖直仍贴底。画布以 idle 的中线对称加宽到装得下所有帧（不裁内容）。适用：格子图导入 / 多张格子图 / 添加图片；不适用：zip 散图、Shimeji、带 pet.json 的包。
//     只在"所有用到的格子都是透明底或抠过背景"时做（和原来裁边的条件一样）。
//   ■ fidget（小动作）每帧 PET_MS.fidget 350ms（原 700，摇尾巴太慢）。
//   ■ （2026-12-22 晚 第三版取代这一条：五张图走「导入文件」→ 切分弹框逐格指定，帧 130×140，有 walk×3、climb×2、blink、angry、eat×2、sit、back、dangle、creep、trip、jump、
//     fidget×2（×2 轮），sleep×2（另出的 1×2，交替 = 呼吸），没有 wake（走 startled）；晃腿竖直按身体对齐（pet-images.js PET_ALIGN_DOWN）、小动作缩到和 idle 一样高（PET_SAME_BODY）。
//     导入时（pet-images-ui.js bodyAlign）同一动作的几帧（走路、吃、扒墙、睡觉、小动作…）以这个动作的第一帧为基准再对一次身体：第一帧照旧和 idle 比，
//     后面几帧和挪完之后的第一帧比（姿势和 idle 差得远的动作也能对上）；没有 idle 当基准时只做这一步。以下是第二版）
//   ■ 自带狐狸重做：三张图（3×2 两张 + 摇尾巴 1×2）按身体对齐后缩到高 140，帧 167×140；fidget = 摇尾巴两格交替两轮（清单里 fox/fidget-1、fox/fidget-2 各引用两次），原来的歪头图删了。
//   ■ 长按 / 右键菜单 pet-menu：「吃什么」pet-menu-food、「去设置」pet-menu-settings（= phone.js openSettings('#pet-settings')：打开手机 → Settings 样式页、滚到桌宠那一栏）。
//   ■ 2026-12-22 晚 节奏调密（用户嫌它一直趴着）：PET_MS walk 4–10 秒（原 12–30）、walkChance 0.8（原 0.6）、jumpChance 0.25（原 0.15）、
//     sitChance 0.45 / sit 5–12 秒（原 0.35 / 8–20）、dangleChance 0.6 / 晃 4–10 秒（原 0.5 / 6–14）、fidget 5–10 秒一次（原 8–16）、扒墙 / 挂顶爬的间隔 climb 2–5 秒（原 4–9）。
//     入睡（2 分钟 / 夜里 30 秒）、吃（1 分钟）不变。
//   ■ 吃完背过身：约定帧 back（两种包都认；格子包名单 pet-pack.js PET_FRAME_NAMES、图片包 PET_IMAGE_FRAME_NAMES、下拉「背过身」）。所有吃（图标 / 气泡）吃完 →
//     state 'back'，画 back；没有 back 借 sit（几种坐姿随机一种，PET_FRAME_ALIASES back → sit）；sit 也没有 = 直接回 idle。保持 PET_MS backMin–backMax（6–12 秒，
//     测试 cookie smalltalk_test_pet_back = 1.5 秒）再回 idle；期间能摸（只冒花、不转身、不换计时）、出菜单、拎走、说话；不走不吃；该睡了直接睡。减少动态照样。
//     标准格子图「互动」第 6 格就是 back。
//   ■ 落在聊天气泡上就啃：松手吸附 / 掉下来 / 被扔过来 / 跳过来落在 bubble 这种沿上（pet.js landPlay）→ 落地动作播完马上吃这条气泡（不等 1 分钟）。
//     走路走上去、聊天重画后按消息 id 接着趴都不算。同一次落上去只吃这一个；1 分钟没人碰会吃的老规矩对气泡照旧。桌面图标仍只按 1 分钟。
//   ■ 依附的东西没了（藏了 / 被拿掉 / 所在视图不显示 / 手机收起）只走一处 pet.js holdCheck → lostHold：正在吃的当场复原、坐 / 晃腿 / 背身 / 吃 / 爬的计时停掉，
//     再往下掉（扒着的松手、挂着的掉）；没真掉（正下方的沿就在脚下）也回到待着。屏幕两侧 / 顶边在手机里换应用不算没了（不变）。
//   ■ 贴的是看得见的边：扒墙按身体不透明的最左 / 最右列贴墙（climb 几帧合起来量，翻转后左右对调；pet.js clingX），挂顶按最上面的不透明行贴顶边
//     （ceiling 帧；没有时 climb 转 90° 后的上边；hangY）。松手时"离墙够不够近"仍按元素盒子判（按被拎着那帧的身体判会让很多原本扒得上的松手扒不上）。桌面图标看得见的那块按主题换（pet-ledges.js TILE_LOOK / tileLookRect）：
//     bubble gum 量线稿 svg 实际画出来的范围，其余主题（含用户导入的）量方板 .ph-tile-plate。
//   ■ 样式页「桌宠」一栏：分隔行只剩「在 RP 页也显示」；格子最后一格「自定义」（pet-new，加号）→ 页内弹框「新增桌宠」pet-new-dialog：
//     一行说明、名字 pet-new-name、PET_SHEET_PRESETS 每张一行（必选 / 可选、动作、「复制提示词」pet-new-copy:<id>、「上传图片」pet-new-file:<id> /
//     文件框 pet-new-input:<id>、缩略图 pet-new-thumb:<id> + × pet-new-clear:<id>）、底部「取消」pet-new-cancel /「导入文件」pet-new-import（文件框 pet-file，
//     = 原来「导入桌宠」那条路 importPetFiles）/「生成」pet-new-go（基础有图、名字不空才可点）。生成 = 每张按自己的预设切、不弹切分弹框，其余同导入
//     （pet-pack-ui.js importPresetPet → pet-images-ui.js importPresetSheets）；像素风不问；成功后不自动选中、照常问选卡；失败留在表单、什么都不写。
//     提示词全文在 src/pet-prompts.js PET_SHEET_PROMPTS（逐字取自 docs/pet-vinegar.md，和 PET_SHEET_PRESETS 绑定，test/pet-prompts.test.mjs 拴住格数）。
//   ■ 下落 / 被扔改成 Shimeji-ee 那套（用户嫌抛物线手感不如它）：一个积分器 pet.js physBody，每 PET_MS.physTick 40ms 一拍，
//     vx −= vx × physDragX（0.05）；vy = vy − vy × physDragY（0.1）+ physGravity（2 像素 / 拍²），终端 500px/s；重力 / 上限按大小倍数放大。
//     下落 = 初速度 0（fall(vy0) 只走竖直）；松手 = 松手前 physSample（100ms）的手速（像素 / 拍，上限 physMaxV 100：60 往上扔碰不到手机顶），没有"够快才算扔"的门槛。
//     手速 < physSnapV（3）时才先看 吸附 / 扒墙 / 挂顶，否则直接飞（轻轻一带也会飘一小段）。出手速度（水平或竖直任一）> physThrownVx（2）这次飞行画 thrown，不然画 fall。
//     手速取松手前 physSample（100ms）里相邻样本（含按下那一点、松手那一点）各算的速度里最大的（短促一甩也飞得出去）；松手前停住超过 100ms = 0。
//     飞行中：脚穿过沿的上沿 = 落上去；碰墙有 climb 就扒、没有就水平速度清零接着落；碰顶能挂就挂、不能就竖直速度清零接着落；不反弹。throwMaxMs 6000 保险。
//     删掉的常量：fallAccel、fallMaxSpeed、throwMin、throwMax、throwGravity、throwSample。测试 cookie smalltalk_test_pet_nothrow = 松手初速度按 0 算。
//     飞行速度上限 physMaxV 28 像素 / 拍（≈ 700px/s，用户：甩得猛时嗖一下就到边上）：初速度和飞行中任何时刻的合成速度都按方向等比压到它以内；
//     代价是往上扔最多升约 110px（离顶边远时扔不上去挂顶）。
//   ■ 扒墙 / 挂顶尽快爬（用户：扒上去看着一直不动）：刚扒上 / 挂上 climbFirstMin–Max（0.3–0.8 秒）就爬第一段，之后每段间隔 climbMin–Max 1–2.5 秒、
//     机会 climbChance 0.85、每段 climbDistMin–Max 40–120px、climbSpeed 25px/s、换帧 climbFrame 180ms（挂顶沿着爬同一组数）；方向随机（用户说不用优先往上）。
//   ■ 吃（用户：放到图标上也不会吃）：根因（实测 + 读代码）——"没人碰 1 分钟"到点时它多半已经不在图标上了：4–10 秒就走 / 跳一次（跳的机会 0.25），
//     跳到墙上 / 地面后自己回不到图标上，2 分钟就睡了；另外来新消息时引擎调了 touch() 把计时清零。改成：
//     · "没人碰"的计时只由用户的操作（点、拖、蹭、菜单）重置，来消息不再重置；
//     · 被用户放到（松手落到 / 扔到）桌面图标上 → 落地动作完了再过 PET_MS.tileBiteMin–Max（3–6 秒）就开吃（pet.js tileBite，landPlay 里按 byUser 设），
//       这几秒不走不跳不睡；自己走上去 / 跳上去的不算；离开那个图标 / 被拎起就作废；
//     · 到点后在能吃的东西上（站着或坐着）就在当前动作结束后马上吃（坐着时 holdUntil 里也查）；扒在侧面时不吃（没做）。
//   ■ 2026-12-22 夜（取代上面"吃"的时机那几条）：「吃」eat 和「啃」gnaw 分开。
//     · gnaw（新约定帧，格子包 gnaw1 / gnaw2，下拉「啃」，退路 gnaw → eat → happy → idle）：啃脚下的桌面图标 / 聊天气泡，state 'gnaw'。
//       eat 只在「吃什么」摇完、菜名出来后播 PET_MS.foodEat（3 秒），state 'eat'；没有 eat 图就不播。
//     · 时机：被用户放上去的（松手落到 / 扔到图标或气泡上）落稳后 userBiteMin–Max（2–4 秒）就啃、这几秒不走开；自己过去的（走 / 跳 / 爬上去）
//       有 selfBiteChance（0.5）决定啃、原地等 selfBiteMin–Max（8–25 秒）再啃（不走不跳，小动作照常；被用户碰 / 拎走 / 脚下换了作罢）；
//       "没人碰满 1 分钟就啃"删了（eatAfter / eatJitter、tileBite 没了）；同一个东西长回来后冷却 gnawCooldown（60 秒）；等啃 / 正在啃时不睡。
//       测试开关 cookie smalltalk_test_pet_gnaw：自己过去的一律啃、只等 1 秒，放上去的只等 0.3 秒。
//     · 啃完最后一口：那个东西在长回来之前不算沿 / 墙（元素或它的方板上挂 data-pet-gone，pet-ledges.js gone 认它），桌宠掉下去，落稳后背过身。
//     · 效果：按 gnawCell（约 7px）分方格，从身前那一侧的上角往外、带抖动的顺序，分 gnawBites（6）口硬切掉；mask 是现画的和元素一样大的位图（data URL，
//       Web Animations 挂上，fill forwards），长回来反过来一批批出现；减少动态一次没了 / 一次回来；复原时清掉 mask、class、data-pet-gone。
//   ■ 改名：「编辑桌宠」最上面「名字」pet-name（导入的两种包都能改；自带狐狸是只读文字）。失焦 / 回车存（pet-pack-ui.js renamePet，一个事务只改 name，
//     清洗同导入 pet-store-format.js cleanPetName；空的不存、恢复原名；只读页说原因）。名字算在"一模一样"的指纹里（petFingerprint 没改）：
//     改名后再恢复改名前的备份，会当成另一只多一份。

// ── 补记：桌宠爬行统一用 creep（2026-12-22，用户定的；和前面几节桌宠补记冲突的以这里为准）──
//   墙上爬、地上匍匐、天花板上爬用同一套帧：creep（趴着往前爬的那两格）。引擎转着画，素材只要一份。
//   ■ 帧的取法顺序（只在一处：pet-acts.js PET_CRAWL_ART，pet.js crawlArt 按它取"包里自己有的第一个"）：
//       墙上 wall：creep → climb；顶边 ceiling：ceiling → creep → climb；都没有 = 没有这个行为（墙边松手照旧往下掉、碰顶不挂）。
//       地上匍匐照旧只认 creep（没有就不匍匐）。所以"能扒墙"= 有 creep 或 climb，"能挂顶"= 有 ceiling、creep 或 climb。
//       climb 现在只是老包的退路：没有 creep 的包画法和以前完全一样（墙上不转、按墙的哪边翻转；顶边转 90°，.pet-ceil-*）。climb 仍是认得的帧名，Shimeji 映射不变。
//   ■ creep 的转法（pet.js crawlPose，phone.css .pet-crawl-*）。素材约定和别的帧一样：头朝 faces（默认左）、脚在画布底边。绕画布中心转，让脚贴住那个面：
//       左手边的墙 .pet-crawl-left 顺时针 90°；右手边的墙 .pet-crawl-right 逆时针 90°；顶边 .pet-crawl-top 180°。
//       头朝着爬的方向：转之前先按需要水平翻转（.pet-flip，scale 先于 rotate 生效）。往上爬头朝上、往下爬头朝下、沿顶爬头朝移动方向；停下保持上一次的朝向，刚扒上去头朝上。
//   ■ 贴的位置：转过之后脚那一边贴着墙 / 顶（pet.js crawlGap：creep 几帧合起来最底下的不透明行到贴着的那个面的距离），换帧时元素不跳。
//       转过来的身体比元素高时（宽画布的包），爬到顶按身体量，头不出活动范围上边（climbTops 的 over）。
//   ■ 扒着时临时换成别的帧（被摸 → happy 之类）：那些帧是站着画的，先摘掉旋转、按那一帧的身体侧边重新贴墙，播完再转回来。被拎起 / 掉下来 / 落地都摘掉。
//   ■ 对外标记不变：state climb / ceiling、data-pet-ledge、data-pet-wall；data-pet-facing 扒墙时 = 墙在哪边（头朝上朝下不写在这里），挂顶时 = 头朝哪边。
//   ■ 标准格子图：move「移动」= walk、walk、walk、creep、creep、jump；extra「进阶」= sit、back、dangle、dangle，改成 2×2（一张 4 格）；其余三张不变，标准图里不再有 climb。

// ── 补记：桌宠啃的三个阶段（2026-12-22 夜，用户定的；和前面几节桌宠补记里"啃 / 吃"的效果冲突的以这里为准，啃的时机、冷却不变）──
//   仍是纯假象（Web Animations 的 mask + 标记，不删节点、不改存储、不发请求、照样能点）。顺序：先有牙印 → 一点点碎 → 最后消失。
//   ■ 一口 = PET_MS.eatBite，两拍：抬头张嘴（gnaw 第一帧，要挪步就这时候挪）→ 咬下去（第二帧），同一拍少一块、身子朝缺口探 gnawNod 像素。共 gnawBites（6）口：
//       第 1 口  只留牙印：嘴咬住的地方缺 pet-acts.js PET_GNAW_MARK 那几个小凹口（gnawTooth 像素一格），一格方块都不碎；
//       第 2–5 口 每口切掉离嘴最近的一批方格（gnawCell 一格；身子底下那一侧的左右距离按 gnawBehind 倍算 = 先啃身前的），缺口从牙印往外长，边缘参差；
//       第 6 口  剩下的全没 → data-pet-gone（不算沿 / 墙）→ 桌宠掉下去、落稳背身 → eatRegrow 后一批批长回来 → 冷却。
//   ■ 嘴在哪（pet.js mouthX / mouthAt，不让用户标）：gnaw 咬合那一帧（没有就按退路借来的那帧）身体下半截、朝向那一侧的边，再往里 gnawMouthIn 个身宽；高度 = 脚踩着的上边。
//       朝左朝右镜像；量不出来 = 朝向那侧的下角附近。开啃前嘴（连牙印、让开圆角）伸在东西外面：先试转身，不行就往里挪。
//   ■ 挪步（gnawShift）：嘴边一格半以内啃空了，下一口前沿着上边挪 ≤ gnawStep；身子底下已经全空了放宽到 gnawStepFar。目标位置身子底下必须还有没啃掉的上边，找不到就不挪。
//   ■ 被打断（离开 state gnaw 就算：被按下 / 点 / 蹭 / 菜单 / 拎走，来消息、页面到后台也一样；touch() 当场停嘴，不等松手）：切掉的留着、剩下的完好、不继续碎；
//       没有 data-pet-gone，仍是沿 / 墙，能站回去；eatRegrow 后从它碎到的那一步往牙印收、长回来，再冷却 gnawCooldown。残缺期间和冷却期内都不啃它。一口没咬下去就被打断 = 什么都没发生。
//   ■ 同一时间只有一个残缺的：去啃另一个 → 上一个当场复原。立刻复原的情形不变（离开手机 / 锁屏 / 桌面拖动 / 收起或换掉桌宠 / 聊天室重画 / 脚下的沿没了）。
//   ■ 减少动态：没有牙印、不探头、不挪步，一口就没 / 一次回来。
//   ■ 测试用标记：被啃的元素上 data-pet-bitten="切掉几格/总几格"（只有牙印 = 0/总数），复原时摘掉。
//   ■ 提示词：互动图第 3 / 4 格写明"嘴凑到身前（画面左侧）的脚边、张大嘴正要咬下去"和"嘴合上、用力咬住"（src/pet-prompts.js 和 docs/pet-vinegar.md 逐字一致），格子数和顺序没变。

// ──────────────── 补记：桌宠上传的大图自动缩小（2026-12-22）────────────────
//   用户定的：AI 出的格子图很大，缩小了用，不要拒收。和前面"原图 ≤ 4096×4096、单张文件 ≤ 8 MB"冲突的以这里为准。
//   ■ 超过 PET_IMG_LIMITS.srcSide（8192）/ srcPixels（4096²）：解码时用 createImageBitmap 的 resize 选项整张等比缩到以内（像素风用 pixelated），
//     格子图按行列等分切，不受影响。安静地缩：不弹框、没有开关、没有界面文字。JPEG 的 EXIF 旋转 90° 时按转过来的宽高算。浏览器不认 resize 时退回画布缩。
//   ■ 拒收只剩：宽或高超过 hardSide（20000）、或超过 hardPixels（2 亿像素）（按文件头判，不解码），提示里写尺寸；
//     直接选的图片文件超过 uploadBytes（30 MB）。zip 里单张仍是 fileBytes（8 MB）、解开总共仍是 totalBytes（32 MB）。
//   ■ 解码只有一处：pet-images-ui.js decodeBytes（zip / Shimeji / 直接选的文件都走它；直接选的文件经 decodeImageFile，表单行的缩略图也用它）。
//   ■ 不超限的小图和以前一样（zip 里本来就存得下的 png / webp 仍原样收）。

// ──────────────── 补记：桌宠按动作名核对 / 更换（2026-12-22，用户定的；和前面几节桌宠补记冲突的以这里为准）────────────────
//   不让人自己数第几行第几列：每一帧直接写动作名。存储形状没变。
//   ■ 名字：pet-images.js PET_FRAME_LABELS（只此一处；叫法和 docs/pet-vinegar.md「格子对应」一致，这次把 吃东西 / 戴耳机听歌 / 坐在边缘晃腿 改成 吃 / 听歌 / 晃腿）。
//     petFrameTitle(label, idx, total)：多帧带序号「走路 2」、单帧不带、表里没有的显示帧名本身。
//   ■ 一格 = pet-images-ui.js frameCell：div[data-fk="pet-frame-cell"][data-frame][data-idx]（空位多 data-empty），缩略图 + 名字 + 按钮；三处共用。
//     选单张图的文件框 pet-frame-file 全框一个（「更换」「添加」点了记住是哪一格）。
//   ■ 「新增桌宠」：「生成」pet-new-go → cutPresetSheets(slots) 切好、不存 → 核对页 pet-review（reviewFrames）：按待机 / 移动 / 反应 / 互动 / 进阶分组，
//     只列上传了的那几张；每格「更换」pet-frame-replace；底部「返回」pet-review-back、「保存」pet-review-save（这时才 importPresetPet(name, cells) 写存储、问选卡）。
//     返回 / 后退键 / Esc / 点外面 = 回表单，图都在；图没动过再点生成，换好的那几格也还在。「导入文件」左边小字 pet-import-hint。
//   ■ 「添加图片」pet-frames-add → 弹框 pet-add-dialog（openFramesDialog）：petFrameSlots(frames) 列出现有的每一帧（更换 / 删除 pet-frame-del）和还缺的标准动作（空位，添加 pet-frame-add），
//     标准以外的动作在最后「其它」。每一步当场落盘（editFrames，写之前核对那一帧还是界面上看到的那张）。底部「完成」pet-add-done。
//     「添加整张格子图」pet-add-sheet（文件框 pet-add-sheet-file）→ 选是标准五张里的哪一张（pet-add-which，下拉 pet-add-preset，默认这只还缺的第一张）→ 自动切 → 核对页（多一个「不要」pet-frame-skip）→ 保存。
//     没了：行列输入、每格选动作、「替换这些动作原有的帧」勾选、一次选几张、往已有桌宠里加 zip（appendFramesFromFiles 整个删了；新导入的「导入文件」那条路不变）。
//   ■ 写入：mergeImageFrames(rec, adds)，adds 每项可带 at = 顶掉第几帧（那个位置没有就接在后面）；原来的 {replace} 选项没了。
//   ■ 能不能删只有 frameDropProblem(rec, name, idx?) 说了算（null = 能；界面给不给按钮、dropFrameName 真删都问它）：
//     删完这个动作还有别的帧 = 能；删完这个动作就没了时，idle 不行、只剩这一个动作也不行。
//   ■ 单独一张图的处理 singleFrame：大图缩小、四角同色就抠背景、裁边、居中、按身体对齐都和切格子图一样，另外缩放到和参照帧一样高、踩同一条脚底线、
//     画布用待着那帧的大小（参照帧 = 同一动作的另一帧 → 被顶掉的这一帧 → 待着）。像素风照这只原来的（新增时没有像素风）。
//   ■ 桌宠这几层弹框用 openLayer 开：叠着时 Esc 只关最上面那层（dialog.js 默认会一起关，表单里传好的图就没了）。
//   ■ 2026-12-22 夜（靠后为准）：编辑弹框里「动作 ×N + 删除」那串列表删了（pet-frames-chip / pet-frames-del 不再有，前面写到它们的地方作废）——
//     「素材朝向」下只留一张「待着」第一帧看朝向（.pet-faces-preview，不随朝左 / 朝右镜像：它是拿来判断素材本身画的朝哪边的）；
//     打开格子界面的按钮改叫「查看动作」、格子界面标题是「「xxx」的动作」（前面叫「添加图片」的都是它，data-fk 没改）；删动作 = 在格子界面里一帧帧删。

// ── 补记：扒墙取帧 climb 优先（2026-12-22，用户定的）──
//   墙上 wall：climb → creep；顶边 ceiling：ceiling → climb → creep（仍只写在 pet-acts.js PET_CRAWL_ART）。
//   前面「补记：桌宠爬行统一用 creep」里的取帧顺序（和"climb 只是老包的退路"）作废，其余不变：画法不变（climb 墙上原样画、顶边转 90°；
//   creep 转着画），地上匍匐照旧只认 creep，"能扒墙 / 能挂顶"的条件也没变。
//   climb 是给 Shimeji-ee 这类老素材包兼容用的（它们有专门画的扒墙图）；我们的标准格子图和自带狐狸没有 climb，不受影响。

// ── 补记：进阶格子图加回 climb（2026-12-22，用户定的；和前面几节桌宠补记冲突的以这里为准）──
//   「进阶」加回两格扒墙，五张又都是 3 列 2 行、六格；前面写"进阶 = 四格 / 2×2"和"标准图里没有 climb"的作废。现在的五张（pet-images.js PET_SHEET_PRESETS）：
//       base「待机」：idle、blink、fidget、fidget、sleep、sleep（必选，其余可选）
//       move「移动」：walk、walk、walk、creep、creep、jump
//       react「反应」：happy、held、fall、startled、angry、wake
//       play「互动」：eat、eat、gnaw、gnaw、music、news
//       extra「进阶」：sit、back、dangle、dangle、climb、climb
//   画了进阶：墙上用 climb、顶边把 climb 转 90°（取帧顺序见上一节，没变）；没画：照旧把 creep 转过来。
//   climb 的素材约定不变：纯侧面，扒在画面左侧（自己左手边）的墙上。自带狐狸不加 climb（用户定的），走 creep。

// ── 补记：手机聊天记忆满了合并（2026-12-22，用户定的；和「补记：手机聊天记忆」冲突的以这里为准；纯逻辑 src/phone-memory.js，请求 ui/phone/phone-memory-run.js mergeOldest）──
//   PhoneRecord.memory? = {on?: true, every?, pick?, max?, merge?: false, since?}（默认值不写；全默认 = 不写字段；类别不变：当前选择，不进备份 / 镜像）
//     默认值：every 60 → 100、pick 5 → 3、max 不限 → 100。以前没写 max 的人现在就是 100（用户要的）。
//     max：0–1000；【0 = 不限】，必须明写（不写 = 默认 100）；memorySettings() 里不限给 null。界面上空着 / 填 0 都存成 0。
//     merge：满了怎么办，默认开，只在关掉时写 false。Me →「聊天设置」→「聊天记忆」的 mem-merge。
//       开 = 任何地方都不因为超过 max 删条目（整理并入、手写添加、改小上限；memoryTrimMax 给 null），只剩 MEM_ITEMS_HARD = 1000 兜底；
//       关 = 原来的行为：写条目时、把 max 改成更小的数时，真删最旧的。单是把 merge 关掉不当场删。
//   合并（花额度）的时机只有一个：一次整理请求成功、条目写完（tidyMemory 的 'done'）之后，条目总数（手写的也算）≥ max（不限 = 永不）→ 发【一次】合并请求。
//     没整理 / 整理失败 / 回 [无] / 手写添加 / 打开记忆页 / 启动都不触发，没有定时器。整理本身先推 upto 落盘再发，所以合并次数 ≤ 成功整理的次数；中途刷新 = 这次不合并。
//     整理占的手机先放开，再用 phoneAutoBlocked() 重新查、claimPhone 重新占（各有各的 3 分钟超时）：整理期间用户排着的消息先发，那次就不合并。
//   合并哪些（memoryMergePlan）：按日期最早的 MEM_MERGE_TAKE = 30 条；不足 MEM_MERGE_MIN = 10 条 = 不合并。（by: 'me' 的不参与这条已废弃，见「手写条目一视同仁」。）
//   请求（memoryMergeMessages）：system 说明 + user（谁和谁 + 那批条目，带日期，会话不跟随现实时间就不写日期）；不带固定规则 / 预设条目 / 角色卡正文；
//     模型同整理（记忆模型，用不了退回手机用的模型），max_tokens = memoryMaxTokens(10) = 4800，usageLog: false。要求最多 min(MEM_MERGE_INTO = 10, 那批条数 − 1) 条。
//   成功条件（parseMergeReply）：解析出 1–10 条而且比那批少。写多了不截断、整个作废。空 / 不合格 / 报错 / 超时 = 什么都不改、不重试、界面不提示。
//   写回（phone-store.js applyMemoryMerge → mergeMemoryItems）：现读核对——聊天记忆和 merge 还开着、那批每一条都还在且文字 / 日期没变，有一条不对就整个作废。
//     新条目替换那批：id 新的、at = 那批里最晚的一条，放在原位置后整体按日期稳定排一次。upto / uptoAt 不动。

// ── 补记：记忆合并条数可设 + 合并结果的验收（2026-12-22，用户定的；上一节里写死的 30 / 10、「模型记的不足 10 条不合并」「1–10 条就算成功」作废，其余不变）──
//   PhoneRecord.memory.mergeTake?：满了一次合并最早的几条，默认 50（不写），10–500；读入和保存时都夹到 max − 1。
//     没写时生效的值也夹（max 40 → 39；存储里仍不写）。max 不限（0）或 < 11（canMergeAt 为假）= 永不合并，值照留；
//     「满了合并」勾着时上限太小也【不删】（勾着 = 任何地方都不删这条没变），想按上限删就把勾去掉。界面 mem-merge-take，在 mem-max 下面；用不上时灰掉。
//   合并哪些（memoryMergePlan）：条目总数 ≥ max，而且 ≥ mergeTake → 按日期最早的 mergeTake 条（不分谁写的）。不够一批就不合并、不凑合：
//     凑合着合会变成每次整理都白跟一次请求；攒够一批才合，合完要再记下大半批新的才有下一次。
//     mergeTake 总夹到比 max 小，所以满了 = 至少 max 条 > mergeTake，一定会合并。
//   请求：n = 实际拿去的条数，要求最多 ceil(n/3)、最少 ceil(n/6) 条（mergeBounds；50 → 9–17）；max_tokens = mergeMaxTokens(n) = 最多条数 × 80 + 4000，封顶 8000。
//   成功条件（parseMergeReply）：结果会替换掉原条目，所以下面有一条不满足就整个作废——什么都不改、不重试、界面不提示：
//     ① 条数在上面的范围里（写多了不截断）；② 每条清洗后 ≤ MEM_TEXT_MAX 字（不截断）；③ 没有一行以拒答开头（抱歉，/ 我无法协助 / I'm sorry…）；
//     ④ 条数不到下限两倍时，第一行不是报错的样子（请稍后再试 / 负载饱和 / rate limit / { / < …）。
//     服务商把输出截断（finish_reason: length）认不出来：llm.js generate 只返回正文，没有这个信息。

// ── 补记：桌宠导入的内存上限 + 啃的格子数（2026-12-22；和「补记：桌宠上传的大图自动缩小」冲突的以这里为准）──
//   zip 散图和 Shimeji 散图：单张宽或高 > zipSide（8192）、或 > zipPixels（4096²）= 按文件头直接拒收（pet-images.js zipSizeProblem），不缩小——防"几十 KB 的包解码出几个 GB"。
//     zip 散图解码时就缩到长边 ≤ zipWorkSide（512），整包位图留着等用户答完「去掉背景色」；Shimeji 一次只开一张。
//   直接选的格子图：单张照旧自动缩小；一次选好几张时，开着的位图加起来 > openPixels（6 × 4096²）= 整批不要，提示少选几张。
//   啃：格子总数 ≤ PET_MS.gnawCellsMax（2000），很长的气泡把格子放大；一般大小的图标 / 气泡不变。

// ── 补记：手机聊天记忆：手写条目一视同仁（2026-12-28，用户定的；和前面几节「手机聊天记忆」冲突的以这里为准）──
//   PhoneSession.mem.items 的条目只有 {id, at, text}：用户手写 / 手改的和模型记的没有区别，也不再记是谁写的（addMyMemoryItem / editMemoryItem 不写 by）。
//   by: 'me' 已废弃：老数据、旧备份、镜像里带着的，normalizeSessionMemory 读入时忽略。没有专门的迁移，这个会话下次因为别的事写回时自然就没了。
//   合并（memoryMergePlan）：所有条目都参与，按日期最早的 mergeTake 条；「攒够整整一批才合并」不变。
//   修剪（trimMemoryItems，「满了合并」关着时）：删日期最旧的（按 at 认，不按数组顺序），不分谁写的。
//   合并写回时的核对（mergeMemoryItems）：只看那批还在不在、文字和日期变没变。点开一条又原样保存 = 没改，不作废。
//   整理（tidyMemory）没变：它只往后加条目，从来不改已有的（手写的、模型记的都一样），已有条目全部放进请求的「已经记得的事」。
//   界面：记忆页所有条目同一种字色（.ph-mem-model 已删）。

// ═══ 补记：读书评论（2026-12-29，用户定的；数据层。纯逻辑 src/reading-comments.js，存取 ui/phone/reading/reading-comments-store.js，发请求 ui/phone/reading/reading-comments-run.js）═══
// Reading 里每本书勾几张角色卡（默认一张不勾），勾了的角色按自己的设定和文化程度给书写【段评】和一篇【总书评】。
// 全是用户亲手点才发的请求，没有任何自动触发、没有自动重试。（前面「读书」一节的「这个应用不发任何模型请求」从此只指读书本身。）
//
// ── 存储 ──
//   'bookcmt:<书 id>'  BookComments：一本书一条，和划线（bookmeta）分开放——划线那条没有划线时整条删掉、每次整条重写，混在一起会互相盖。
//   什么都没有（没勾、没评论、没进度）= 没有这条键。删书时和正文、划线同一个事务删。
// @typedef {{v: 1, id: string, cards?: string[], names?: Record<string, string>, prog?: Record<string, BookProg>, items?: BookComment[], reviews?: Record<string, {text: string, at: number}>}} BookComments
//   cards 勾了的卡 id（按勾选顺序 = 发请求的顺序，最多 20）；names 卡 id → 名字（写评论 / 勾选时记下，卡删了还能显示是谁写的）；
//   reviews 卡 id → 总书评（每角色每本一篇，重新生成 = 覆盖；最长 10000 字）。
// @typedef {{seg: number, off: number, done?: true}} BookProg   这个角色已经写到哪：下一批从第 seg 块第 off 个字开始；{seg: 块数, off: 0} = 全书写完；done = 总书评也写了。没写过 = 没有
// @typedef {BookHighlight & {card: string, text: string, para?: true}} BookComment
//   位置和划线同一个形状（from / to = {floor: 段号, swipe: 0, offset}，q = 原文片段），所以 reading.js paintableHighlights(comments.items, segs) 直接能画（返回的 id 就是评论 id）。
//   card 谁写的；text 评论（模型写的最长 500 字，用户改的最长 2000 字）；para: true = 评的是整个自然段（没有 = 钉在某一句上）；at 写的时间。没有 note / whole。一本书最多 5000 条。
//   用户自己的评论【不存在这里】：就是现有划线上的备注（bookmeta 的 highlights[].note），用到时现读。
// PhoneRecord 上两个可选字段（默认不写；当前选择：不进备份 / 镜像，恢复不动本机的）：
//   bookModelRef?: {endpoint, model}   书评模型；没设 = 手机模型（没另选手机模型 = 跟 RP 的）
//   bookBatch?: number                 每批多少字，5000–200000，默认 50000
// PhoneRecord 上书评预设库的两个可选字段（见下面「书评预设库」）：bookPresets?: BookPreset[]（内容：进备份 / 镜像，恢复取并集）、bookPresetId?: string（当前选择）
//   （2026-12-30 删了 bookNotesLen「私聊里带书评的字数」：勾了就全带。旧记录里有这个字段 = 读入时丢掉）
// PhoneSession.bookNotes?: string[]    （只私聊）这个会话带哪几本书的书评（书 id，最多 20 本）；一本不带 = 不写。书删了留下的 id 发请求时忽略。
//
// ── 请求 ──
//   2026-12-30 用户定的：书评和手机私聊、RP 预设都无关，用自己的【书评预设】（下一节）。写段评的一次请求（reading-comments.js commentMessages）从上到下：
//     ① system：预设里和角色无关的条目
//     ② system：这一批原文，按自然段编号
//     ③ user：这个角色是谁（卡的描述 / 性格 / 场景 / 示例对话）+ 世界书【常驻】条目 → 预设里带角色宏的条目 → ④ 它在这本书里以前写的（最近 12000 字）、别的角色和用户
//        （称呼「读者」）落在这一批里的评论（最近 12000 字）→ ⑤ 固定的输出格式（程序写死，不属于预设，用户怎么改预设都改不坏解析）
//     ①② 对同一批里的每个角色【逐字节相同】：几万字原文只有第一个人付全价，后面的人吃上游的提示缓存。
//     哪些条目算「带角色宏」：拿真角色和一张假卡各算一遍，结果不一样的（{{char}}、{{description}}、读了前面条目里按角色 setvar 的变量……）排到 ③ 后面，互相之间顺序不变；
//       {{random}} / {{roll}} 在书评里按条目固定、{{time}} 一批里用同一个时刻，所以它们不影响 ①。<% %> 模板整块去掉不算；变量用一次性的，不读 RP 的、不落盘。
//     {{user}} = 「读者」，{{persona}} 是空的（不读 RP 人设、手机资料、好友验证消息、「我的姓名」）。卡自己的系统提示 / 历史后指令 / 深度提示不带（那是写给 RP 的）。
//     显式缓存标记（经 OpenRouter 用 Claude 才有这回事）：这一批这次有 ≥ 2 个人读才请上游写（末尾两条 system 各一个断点，见 openai-shared.js）；只有一个人读、总书评 = 不请。
//   采样参数 = 书评预设里的，max_tokens 由程序定（段评 8000 / 总书评 6000）。模型 = bookModelRef。
//     模型一行一条：「[编号] 评论」或「[编号]「原句片段」评论」。
//     编号不在这一批里的行丢掉；片段在那一段里找不到唯一位置 = 退回整段。一次最多认 60 条。一条能用的都没有 = 这一批算他没话说：
//     不写评论、进度照推、接着往下（不然每点一次「继续」都重付同一批）；同一个人连着两批都这样 = 停下报错（多半是拒答），那两批的进度已经推过去了。只在一次运行里按人算，中间写出东西就清零。
//     总书评的回复要以单独的标记 [总书评] 开头（固定输出要求里写的，不在预设里）；parseReview 取第一个行首标记之后的全部当正文（也认【】［］、后面带冒号），正文不含标记。
//     没有标记 / 后面是空的（拒答、跑题、空回复）= 失败：不存、不盖原来那篇、不标 done、不重试，停下报错。
//   总书评的一次请求（reviewMessages）：① system 预设里和角色无关的条目 → user：角色设定、带角色宏的条目、书名和目录（按字数分段的书不带；最多 300 条、每条 40 字，多了略中间）、它自己这本书的全部段评、全书最后 10000 字以内的原文（从段落开头起，短书整本）、固定的输出要求。不发整本原文、不发别人的。
//   顺序：【同一批原文，几个角色按勾选顺序紧挨着发】（批 1：A、B；批 2：A、B……），全部段评写完再各写总书评（A、B）。后面的人看得到前面的人刚写的。
//     进度各记各的：某人这一批失败 / 被停，下次只补没写到的人和批（落后的人先单独追上来，再一起往下）。每次的结果和「写到哪」一个事务写成功了，才发下一次。
//   停止 / 失败 / 刷新：当场停，正在写的那一次的半截不要，前面写好的都在，进度停在最后写成功的那一批。
//   跑着时勾选框灰着（这一轮发给谁开跑时就排好了）；跑的过程中卡被删了 = 他剩下的请求都跳过、总次数减少，不算失败。
//   只能写全书（2026-12-30：「这一章 / 读到这里 / 整本」三个范围、用户读到哪都删了），每批多少字由 bookBatch 定。
//   【不占手机】（不调 claimPhone）：一键全书可能要跑几十分钟，占着的话这段时间聊天全得排队；它写的是自己那条键（事务里现读现改），和聊天回复互不相干，
//     同 RP 和手机可以同时生成一个道理。自己有一个「同一时间只跑一个」的标记；跑着时不能恢复备份（ui/backup.js importBlocked）；写入权被顶走时当场停。
//
// ── 书评预设库（2026-12-30）──   存的是【酒馆预设原格式】，展示 / 修改用 RP「预设」页那一套界面（用户定的）；和 RP、手机聊天的预设各存各的、互不影响。全局选中一套，所有书、所有角色共用。
// @typedef {{id: string, name: string, preset: Object, createdAt: string, updatedAt: string}} BookPreset   和 PresetRecord 同一个形状，preset = 酒馆预设本体
//   读入 / 保存 / 导入 / 恢复都过 phone-data.js normalizeBookPreset：cleanPresetBody 去掉连接信息、校正正则；prompts 是有 identifier 的对象，prompt_order 至少有一份列表。
//   所以存储、导出、备份、镜像里不会有反代地址 / 密码。别的字段（占位、正则、预填充、上下文上限……）书评不用，但照原样留着，导出去还是一份完整的酒馆预设。
//   发请求时才挑（reading-presets.js bookPresetForRequest(rec) → {texts: string[], params}）：启用的文字条目按 100001 那份顺序表排，占位 / 空的不要，角色和「聊天内 @深度」不看，
//     一律当普通文字；采样参数同 RP（llm.js samplerParamsFromPreset），去掉 max_tokens；正则、预填充、上下文上限不用。原文、角色设定、旧评论、输出格式放哪由程序定（上面 ①–⑤）。
//   'default' = 「默认书评预设」：永远在库里第一个，不能删、可以改、能恢复出厂；没改过就不存（用内置的 reading-comments.js DEFAULT_BOOK_BLOCKS / DEFAULT_BOOK_PARAMS）。
//   PhoneRecord.bookPresetId：选中哪套；不写 = 'default'，指着的那套不在了 = 'default'。
// phone-data.js（纯函数，record = phoneMem.record）：
//   bookPresetLibrary(record) → BookPreset[]      全部（'default' 第一个）     ↔ presetLibrary
//   bookPresetId(record) → string                 选中的 id                     ↔ globalPresetId
//   resolveBookPreset(record) → BookPreset        选中的那套
//   builtinBookPreset() → BookPreset              出厂的一份拷贝                ↔ builtinPreset
//   normalizeBookPreset(p)、DEFAULT_PRESET_ID（'default'，两个库共用）
// phone-store.js（写的会被只读 / 恢复中拒绝，抛带原因的 Error）：
//   bookPresets() → BookPreset[]                  存下来的（没改过的内置不在里面）                            ↔ chatPresets
//   saveBookPreset({id?, name?, preset?}) → Promise<BookPreset>   没 id = 新建；只改给了的字段（preset 整个换）；改名 = 只给 {id, name}，撞名自动加「 (2)」   ↔ saveChatPreset
//   createBookPreset() → Promise<BookPreset>      新建一套，内容 = 出厂的                                     ↔ createChatPreset
//   deleteBookPreset(id) → Promise                'default' 抛错；删的是选中的那套 = 选中改回 'default'     ↔ deleteChatPreset
//   resetDefaultBookPreset() → Promise            恢复出厂                                                    ↔ resetDefaultPreset
//   setBookPreset(id) → Promise                   选中这一套（不在库里 = 抛错）                               ↔ setGlobalPreset
//   importBookPresetText(text, fileName?) → Promise<{dup: boolean, preset: BookPreset, note: string}>   只认酒馆预设（≤ 5 MB、嵌套不能极深：不然整份备份以后恢复不了），认不出 = 抛错；名字 = 文件名；
//     dup = 已有同名同内容的，没再加，preset 是已有的那套；note = 「去掉了连接信息」那句；不改选中
//   弹框开着时拖进页面的文件归它（app.js 的 drop 先问 dropOnBookPresets(files) → boolean），和点「导入」同一条路，不进 RP；没开 = 照旧 importFiles。
// 界面（ui/phone/reading/reading-preset-page.js openBookPresets()）：书架「设置」→「管理」。画法和编辑都是 ui/tab-preset.js renderPresetPage(src)，src = 预设来源（那边的 PresetSource）：
//   RP 一个、书评一个，共用的函数必须传 src、没有默认值。书评这边没有：模型选择、跟预设的正则去向、上下文上限、回复长度、「添加本地模型预设」、「合并连续 system」；
//   多出：「新建」、默认那套的「恢复出厂」。导入 / 新建后切过去（同 RP）。导出 = 酒馆格式 JSON。改动停手 0.4 秒后存回库里，下一次书评请求就用新的；不碰 RP 的预览。
//
// ── reading-comments-store.js 导出 ──（写的都会被只读 / 停止保存 / 恢复中拒绝：抛带原因的 Error；书不在书架上 = 什么都不写、返回 null）
//   getBookComments(bookId) → Promise<完整形状 {v, id, cards: [], names: {}, prog: {}, items: [], reviews: {}}>   没有 / 坏了 = 全空，不抛
//   setBookCards(bookId, cardIds) → Promise<完整形状|null>        整份换掉勾选（传进来的顺序 = 发请求的顺序）；取消勾选不删它写过的
//   editComment(bookId, commentId, text) → Promise<boolean>       空文字不改，返回 false
//   deleteComments(bookId, commentIds) → Promise<number>          真删了几条
//   clearCardComments(bookId, cardId) → Promise<number>           清掉这个角色在这本书的全部段评 + 它写到哪（再点生成 = 从头重新写它的，别人不动）；总书评当场不动，但下次全书生成会连总书评一起重写覆盖（确认框写明了）。返回删了几条
//       正在写书评时拒绝（抛错）：跑着的那一轮按旧进度排好了，清掉再写会接不上
//   （2027-01-01 删了 setReview：角色的总书评界面上只读，只能重新生成）
//   listCommentedBooks(cardId) → Promise<{id, title, mine: number, review: boolean, user: number}[]>
//       书架上【全部】的书（用户定的，没东西的也列）：mine 这个角色的段评数、review 有没有总书评、user 用户在这本书划线上写了几条备注。「+」面板的勾选列表用
//   chatNotesFor(session) → Promise<string>                       私聊里带的那段文字（phone-gen.js 用；没有 = ''）
//   onCommentsChange(fn) → 取消函数                                fn(bookId)：这本书的评论记录变了（包括跑的过程中每写下一批）
// ── reading-comments-run.js 导出 ──
//   （runBatch 和它的 scope / at / cards、结果里的 reached 2026-12-30 删了）
//   runBook({bookId, onProgress?}) → Promise<BookRunResult>       写全书：勾着的人段评写到末尾 + 各一篇总书评，顺序见上；从各自记到的地方接（停了 / 失败了再调一次就是「继续」）。
//       全都写完了 = 什么都不发，返回 {ok: true, requests: 0, done: true}（没有「全书重新生成」；想重写某个人的先 clearCardComments）。一条段评都没有的（用户删光了）跳过总书评，不算失败、不算进次数
//   runReview({bookId, cardId, onProgress?}) → Promise<BookRunResult>             只（重新）写一篇总书评（覆盖）
//   estimateRun({kind: 'book', bookId}) → Promise<{requests, batches, chars, cards: string[], skipped: number, reviews, resuming: boolean, error?: string}>
//       runBook 现在点下去会发几次，同一套算法，不发请求、不必先调（开跑前没有次数确认）；界面显示状态用：requests 0 且没有 error = 全写完了，resuming = 有人是接着上次写的
//       batches 段评请求几次、chars 一共要读多少字原文（都是各人加起来）；skipped = cards 里这次一次请求都不发的人数
//   stopComments()；commentRun() → BookRunState|null（没在跑 = null）；onCommentRun(fn) → 取消函数，fn(BookRunState|null)：开始 / 每发一次 / 结束都叫
//   bookRunBlocked() → string|null    现在能不能开始（只读、恢复中、已经在跑、书评模型没配好……的原因）
// @typedef {{bookId: string, kind: 'book'|'review', done: number, total: number, cardId: string, name: string, phase: 'comments'|'review', stopping: boolean}} BookRunState
//   done 已经完成几次请求、total 一共几次；cardId / name 正在写的是谁；onProgress 收到的也是它
// @typedef {{ok: boolean, requests: number, added: number, reviews: number, done?: true, stopped?: true, error?: string, cardId?: string}} BookRunResult
//   永不抛错。ok = 全做完了；done = 一次都没发，因为全书都写完了；stopped = 用户停的（不用提示失败）；error = 给人看的原因、cardId = 停在谁那；added 这次新写下几条段评
// ── phone-store.js ── setBookModelRef(ref|null)、setBookBatch(n)、setSessionOptions(id, {bookNotes: string[]})
//   读：reading-comments.js batchSizeOf(record)；record.bookModelRef
//
// ── 手机私聊带书评 ──
//   phone-gen.js：私聊、会话勾了书、用户亲手发的请求（同「听歌那句」：自动请求不带）→ args.bookReviews = 那段文字，phone-prompt.js 放在最后一条 system 里、「听歌」那句后面。
//   内容：每本勾了的书里【这个角色自己写的全部】= 总书评 + 所有段评，再加【用户在这本书划线上写的全部备注】（各带一小截原文；2026-12-30 用户要求加回来），不带别的角色的。
//     没有字数设置，只有一个保险上限（reading-comments.js NOTES_MAX 6 万字，超了先丢最旧的段评 / 备注，总书评优先留）。有什么带什么：哪样没有就没有那一段（只有用户备注 = 只带备注），三样都没有的书什么都不加。没勾 / 没有东西 = 不放，请求逐字节不变；第一条 system 和历史永远不动。群聊不带。
//
// ── 备份 ──
//   跟着书走：zip 的 books/NNNN.json 多 id（备份里的书 id，只用来换算）和 comments（BookComments 去掉 v / id）；镜像 '书/书评/<书 id>.json'。不带书的一键备份里没有评论。
//   恢复：段评和总书评取并集（mergeComments：同 id 或「谁写的 + 位置 + 文字」一样 = 同一条，本机的不动），勾选本机有就用本机的；卡 id 按 planBackupImport 的 maps.cards 换算。
//     进度每个角色取更靠后的那份（评论并进来了、进度不跟上的话「继续」会重付一遍）；位置取了备份的或两边一样、备份带 done、并完真有他的总书评 → 记 done。
//   书恢复后换了新 id：这次新加进来的会话上的 bookNotes 在并完书之后换算（phone-store.js remapSessionBooks），所以带书的备份换了浏览器也对得上。
//   书评预设库：不跟着书，在备份的 phone.bookPresets（一键备份也有）、镜像的 '手机/手机设置.json' 里。恢复取并集，规矩和聊天预设一样（phone-backup.js mergePresets）：
//     内容相同的跳过；备份里改过的默认、本机的没改过 → 直接当本机的默认，否则另存成「默认书评预设（来自备份）」；撞名加「 (2)」。选中哪套（bookPresetId）不进备份、恢复不动。

// ═══ 补记：聊天预设分私聊默认和群聊默认（2026-12-30，用户定的；上面各节里的「全局默认」以这里为准）═══
//
// 起因：只有一个「全局默认」时，想让群聊用另一套只能一个会话一个会话去选。
//
// ── 存储（'phone' 记录，【设置】）──
//   defaultPresetId?: string        字段名不变，含义改成【私聊默认】。'default' 时不写；指向的那套不在库里 = 丢掉。
//   groupDefaultPresetId?: string   【群聊默认】。没有 = 跟私聊默认（老用户升级后行为和存储形状都不变，不用迁移）。
//     明确选过就照写，包括 'default' 和正好等于私聊默认的——以后私聊默认换了，群聊不跟着变。指向的那套不在库里 / 不是字符串 = 丢掉。
//
// ── 哪套生效（phone-data.js）──
//   会话的 presetId（在库里，或是 'default'）→ 群聊：groupDefaultPresetId → defaultPresetId；私聊：defaultPresetId → 'default'。
//   globalPresetId(record, group = false)、effectivePresetId(record, presetId, group = false)、resolvePreset(record, presetId, group = false)：
//     group = phone-kind.js isGroupChat(会话或目录条目)，【有会话的地方都要传】；没有会话语境 = 私聊默认。
//   followsRealTime(record, session) 自己从 session 上看是不是群（会话和目录条目都行）。sessionsUsing 的 effective 回调多收一个 group。
//
// ── 改（phone-presets.js 的计划，phone-store.js 写）──
//   setGlobalPreset(id, {group?: boolean}) → globalPresetPlan(record, id, group)：只改那一个字段，不碰另一个、不碰任何会话的 presetId。
//   删预设（deletePresetPlan）：是私聊默认 → 删 defaultPresetId（回 'default'）；是群聊默认 → 删 groupDefaultPresetId（跟私聊默认）；会话上指着它的照旧清掉。
//   两种改法之前都先 catchUpBeforeFollow(改完的记录)（见「补记：跟随现实时间」）。
//
// ── 备份 ──
//   PhoneBackup.groupDefaultPresetId，和 defaultPresetId 同一类（data-inventory.js phoneChat）：空浏览器直接用；已有数据时按内容比、并进同一句问话，答「是」指到换算后的那一套。
//   备份里没写 = 本机的不动。备份里是没存过的出厂默认：对到本机内容是出厂的那一套，本机没有这样一套 = 不问也不动。

// ═════════ 补记：书内搜索（2026-12-30） ═════════
//
// 全部只在内存：没有新的存储字段、不进备份、不发请求。坐标同划线：段号 + 段内第几个字。
//
// ── 纯逻辑（reading.js）──
//   foldCase(s) → 小写但长度不变；findInText(hay, needle, max) → 起点数组（不重叠）。
//   findInBook(segs, needle, {from, max = BOOK_FIND_MAX, fold, slice, now, pause, cancelled})
//     → Promise<{hits: [{seg, off}], more, at} | null>。needle 要先过 foldCase；从 from 往后扫、绕回开头，超过 max 时 more = true；
//     列全了：hits 按书里顺序、at = from 之后第一处（没有 = 0）；more：hits 按扫的顺序（from 起绕回）、at = 0。取消 = null。
//
// ── 界面（ui/phone/reading/reading-find.js）──
//   buildFind(host) → 搜索栏节点；openFind / closeFind / findOpen / paintFind。
//   host（reading-reader.js 给）：segs() / rendered() / textNode(i) / top() / visibleAt(seg, off, len) / reveal(seg, off, len) → Range / changed()。
//   后退键层（reading-app.js readingLayers）：模式层 → 'find' → 'toc'（目录或浮层）。
//   CSS highlight 名：rd-find、rd-find-cur、rd-find-flash。

// ═════════ 补记：Prepreset（2026-12-30，用户定的） ═════════
//
// 从已有的预设里勾条目，拼成一套新预设。三种：'rp' = RP 预设库、'chat' = 手机聊天预设库、'book' = 书评预设库。
// RP 和读书是酒馆预设原格式，Chat 是条目式 blocks；草稿统一成一个有序列表，保存 / 导出时才变回目标那种。
//
// ── 规矩 ──
//   · 底子：点「新建 ××」= 那一种的【出厂】默认（不是用户改过的默认）；点库里已有的一套（出厂那套也列）= 复制它当底子。都是：占位、文字条目、顺序、开关、
//     采样参数、别的设置整份复制进草稿，原来那套一个字不动，保存仍是库里新增一套。复制已有的：名字是「原名 副本」；同格式整条复制，identifier 不换
//     （之后勾进来的新条目发 pre-N 时跳过草稿里已经用着的）；挂在 extensions 上的东西（正则、酒馆助手脚本等插件数据）整个不带，只留空的 regex_scripts；
//     顺序表里没有的定义同样不带。下面说的「底子那套」= baseId 那一套：它的条目显示为勾着、不标「来自」，采样参数没换过时那个勾灰着；出厂那套这时只是普通来源。
//   · 来源 = 三个库的所有预设 + 各自的出厂默认。出厂那套的 id 一律是 BUILTIN_ID（'@builtin'）；Chat / 读书里用户改过的默认另列一行，id 是 'default'。
//     只列在顺序表里的条目（RP「预设」页看得见的那些）；顺序表里没有的定义不列。
//   · 勾一条 = 复制进草稿，开关照来源里的（用户 12-30 改的：开关是预设的一部分；跨格式也带过去，酒馆顺序表的 enabled ↔ Chat 条目的 enabled）；同一来源的同一条只能勾一次。取消勾 = 按来源拿掉，改过文字的也拿掉。占位条目不能勾。
//     底子自己的文字条目在底子那套上显示为勾着；去掉后再勾回来用原来的 identifier（这个 identifier 已被别的条目占着时发新的）。
//   · 自动去重（2027-01-01，用户定的）：勾上时草稿里已有名字（去首尾空白）和正文都完全相等的文字条目（来自哪套、开没开不算；跨格式一样；名字都空也算）
//     = 不新增，第一条原地换成新勾的（开关、角色、深度、来源按新的；酒馆的 identifier / system_prompt、Chat 的固定 id 留旧的）。
//     被换掉的那条在它原来那套里变成没勾；取消勾新的 = 删掉，旧的不回来。只同名、正文不同 = 两条。占位和采样参数不参与。
//   · 新条目插在哪（占位当路标，让条目相对占位的位置和在来源里一致；只决定勾上那一刻放哪，已有条目的顺序一概不动）：
//     同一种格式（酒馆格式 = RP / 读书，或都是 Chat）：往前找来源里最近的、草稿里也有的占位（酒馆 = identifier，Chat = 固定条目 id）→ 放在它后面那一段（到下一个占位为止）；
//       来源里它前面根本没有占位 → 放在来源里它后面最近那个占位的前面那一段；草稿里对不上任何一个 → 草稿第一个占位之前那一段。
//       段内：同一套来源的条目保持来源里的先后；段里没有同来源的 → 段尾。
//     跨格式：只认「聊天记录」（chatHistory / m-history）：来源里在它之前 → 草稿的它前面那一段末尾，之后 → 它后面那一段末尾。
//     来源或草稿没有占位（跨格式时：任一边没有「聊天记录」）→ RP / 读书插在「聊天记录」前面（没有 = 最后一个文字条目后面，一个都没有放最后）；
//       Chat 插在最后一个文字条目后面，一个都没有时放「程序规则」前。
//     占位条目能拖，不能去掉、不能改字；RP 的占位能开关，Chat 的不能。
//   · 采样参数整组算一个可勾的，后勾的为准。同一种：整组换掉（那套没写的项 = 去掉）。跨种类：只取三种都认的七项（temperature、top_p、top_k、min_p、repetition_penalty、
//     frequency_penalty、presence_penalty）里那套写了的，别的保留现在的值；回复长度、上下文上限只在同一种之间换。换进 Chat 时等于没设的（top_k 0、min_p 0、重复惩罚 1）= 去掉那一项。
//   · 转换：RP ↔ 读书 = 整条复制（角色、位置、深度、不认识的字段都在），identifier 换新的，system_prompt 改成 false；
//     酒馆 → Chat = 只剩名字（最长 80 字）和文字，角色 / 位置 / 深度 / 顺序 / injection_trigger 都丢；Chat → 酒馆 = 一条 system、相对位置、启用的条目。宏原样。
//     Chat → Chat：来源是「开头设定 / 性子和习惯 / 怎么回」（id sys / traits / format）的，草稿里排在最前面的那条顶用这个固定 id（程序按 id 认它们，见「条目式聊天预设」）。
//     Chat 里一条「开头设定」都没有时，程序会在「角色与资料」最前面放出厂的角色介绍（聊天预设本来的规矩）。
//   · 跟着预设的正则、酒馆助手脚本、连接信息都不带。上限用目标库现成的：Chat 300 条、一条 10 万字（超了 = 勾不上 / 改不成，给原因），书评 5 MB；Chat 导出文件 1 MB。
//
// ── 界面的规矩（ui/phone/prepreset/prepreset-app.js、prepreset-drawer.js）──
//   · 桌面第 8 个应用 'prepreset'（apps.js APPS 最后一个；老布局由 phone-desk.js 放进第一个空格）。
//   · 画面：选择页 → 主页。选择页从上到下：「选择编辑：」、「新建 RP 预设 / 新建聊天预设 / 新建书评预设」（data-fk pre-kind-<kind>）、
//     RP → 聊天 → 书评三段库里已有的预设（pre-bases-<kind>，行 pre-base，样子同抽屉里收起的预设行，不能滑、不能展开）；每次回到这一页都重读。
//     草稿在内存，离开应用留着。进应用时内存里的草稿优先，其次暂存的，都没有才到选择页。
//   · 自动暂存：草稿改过（勾 / 取消勾条目或参数、拖动、删、开关、改字、改预设名、恢复底子的参数）停手约 1 秒写进暂存那一格；刚建 / 刚复制、一处没改的不写；
//     内容和格子里的一样不写。回桌面 / 后退出去、打开保存弹框前、页面切到后台时立刻补存。丢弃和保存进库时取消还没触发的那次，期间不写。
//     成功不提示；写不了（只读、恢复中……）静默，只 console.info。「暂存」按钮照旧：立刻存、提示「已暂存」、失败说原因。
//   · 删条目：主页行左滑露出删除（card-swipe.js；起手在拖动把手上不算滑），鼠标右键菜单；不确认。占位条目不能滑。
//     抽屉条目行：左边只读勾选框 = 它在来源那套里开没开（关着的整条变淡）；行最右的勾选框 = 加不加进主页（占位条目没有；采样参数行只有右边的）。
//   · 主页标题栏右边「☰」开合抽屉（在应用内部、标题栏下面，右侧滑出）；页签 RP / 聊天 / 读书，左右滑切（drawer-swipe.js 带 root / tabs / panelClass / media / isOpen 参数）。
//     抽屉里的页 class 是 pre-pane、id 是 tab-pre-<kind>（不能叫 .tab：右侧面板切页签会给全文档的 .tab 换 active）。
//     三页一直占着位置、只藏看不见的（不用 display:none），所以各记各的滚动位置；「导入预设」是抽屉底部单独一条底栏，导进当前页签对应的库。
//   · 后退键只多一层：抽屉开着（'prepreset:drawer'）；主页后退 = 回桌面，不弹确认。
//   · 「丢弃」清不掉暂存（只读、正在恢复）时说原因，内存里的草稿照样扔掉。
//   · 主页显示的就是结果。主页顶栏从左到右：丢弃、名字、保存、暂存。「丢弃」「保存」先弹确认框。
//   · 暂存 = 整份草稿存到本机（手动或自动），只有一格，新的覆盖旧的。打开应用时有暂存的 → 直接进那一份（用户 12-30 改的，不弹框；想新开就「丢弃」）。
//   · 丢弃 = 这份草稿整个不要：没暂存的改动和已经暂存的那一格都清掉（clearStashedPreDraft），回到选种类那一页。
//   · 保存 = 对应库里新的一套（撞名加「 (2)」），不动已有的、当前选中和默认；成功后自动清掉暂存那一格——不管那一格里是不是同一份草稿。
//
// ── 存储 ──
//   'predraft' = {v: 1, draft: PreDraft}，没暂存过（手动、自动都没有）= 没有这条键。不进整体备份、恢复备份不动它；进镜像文件夹（Prepreset/暂存.json），从镜像恢复时本机没有暂存才用镜像里的。
//   形状不对 = 当没有（unpackPreDraft 返回 null，不抛错）。写之前去掉连接信息。不发给模型，前端卡和脚本读不到。
//   来源预设后来删了 / 改了：草稿里的条目是复制件，照常能用，只是来源那边显示不出「已勾」（从镜像恢复到新浏览器后预设换了 id，也一样）。
//
// @typedef {'rp'|'chat'|'book'} PreKind
// @typedef {{kind: PreKind, id: string, name: string, builtin: boolean}} PreSourceInfo
// @typedef {{temperature?: number, top_p?: number, top_k?: number, min_p?: number, repetition_penalty?: number, frequency_penalty?: number, presence_penalty?: number,
//     max_tokens?: number, max_context?: number}} PreParams   三种用同一套键名；max_context 只有 RP 有，max_tokens 读书没有
// @typedef {{id: string, name: string, content: string, enabled: boolean, marker: boolean, role: 'system'|'user'|'assistant', depth: number|null, raw: Object}} PreSourceEntry
//     marker 真 = 占位，不出勾选框；depth = 聊天内 @深度，null = 相对位置；raw 界面不用
// @typedef {PreSourceInfo & {entries: PreSourceEntry[], params: PreParams}} PreSource
// @typedef {{key: string, name: string, content: string, enabled: boolean, marker: boolean, role: string, depth: number|null,
//     from: {kind: PreKind, id: string, entry: string}|null, fixed?: string, block?: Object, prompt?: Object}} PreEntry
//     key 草稿里的唯一 id（界面拿它找行）；from 来自哪套的哪条（占位 = null）；fixed / block / prompt 界面不用
// @typedef {{kind: PreKind, name: string, entries: PreEntry[], params: PreParams, paramsFrom: {kind: PreKind, id: string}, baseParams: PreParams,
//     baseId: string, baseName: string, rest: Object, seq: number}} PreDraft
//     name 界面直接改；其余的改动一律走下面的函数
//     baseId = 底子是哪套（出厂 = BUILTIN_ID）；baseName = 它复制时的名字（出厂 = ''）；baseParams = 它复制时的采样参数（「恢复底子的」回到这里，不回头读库）。
//     以前存的暂存没有 baseId / baseName：读回来当出厂默认。
//
// ── src/prepreset.js（纯逻辑，同步；草稿原地改，来源不改）──
//   PRE_KINDS、BUILTIN_ID、PRE_PARAMS（[键, 显示名][]）、PREDRAFT_KEY
//   createPreDraft(kind, {rpDefault?: Object, base?: {id, name, body}}) → PreDraft   base = 拿哪套当底子；界面用 store 的 newPreDraft / copyPreDraft
//   makePreSource(kind, {id, name, builtin?, body}) → PreSource               界面用 store 的 loadSource
//   listPreParams(params) → {key, label, value}[]                             来源和草稿的 params 都能传；空数组 = 什么都没设
//   checkedPreEntries(draft, kind, id) → Set<string>                          这套里勾着的条目 id
//   isPreParamsFrom(draft, kind, id) → boolean                                采样参数现在是不是这套的
//   checkPreEntry(draft, source, entryId) → {ok: true, key} | {ok: false, error}
//   uncheckPreEntry(draft, kind, id, entryId) → boolean
//   checkPreParams(draft, source) → void；resetPreParams(draft) → void        取消勾 = 回到底子的那组
//   removePreEntry(draft, key) → boolean                                      占位 = false
//   movePreEntry(draft, from, to) → boolean                                   下标
//   editPreEntry(draft, key, {name?, content?, enabled?}) → {ok: true} | {ok: false, error}
//   preDraftName(draft) → string；preDraftBody(draft) → Object（可能抛 Error）；preDraftFile(draft) → {file, fileName}（可能抛 Error）
//   packPreDraft(draft) → Object；unpackPreDraft(any) → PreDraft|null
//
// ── src/ui/phone/prepreset/prepreset-store.js（失败一律抛 Error，message 给人看）──
//   newPreDraft(kind) → PreDraft（同步，出厂默认当底子）
//   copyPreDraft(kind, id) → Promise<PreDraft>                                复制库里的一套当底子
//   listSources() → Promise<{rp: PreSourceInfo[], chat: PreSourceInfo[], book: PreSourceInfo[]}>   出厂的在第一个
//   loadSource(kind, id) → Promise<PreSource>
//   savePreDraft(draft) → Promise<{id: string, name: string}>
//   exportPreDraft(draft) → Promise<{file: Object, fileName: string}>         界面自己 download(fileName, JSON.stringify(file, null, 2))
//   stashPreDraft(draft) → Promise<void>
//   loadStashedPreDraft() → Promise<PreDraft|null>                            不抛
//   clearStashedPreDraft() → Promise<void>
//   importPresetFiles(kind, File[]) → Promise<{ok: boolean, id: string|null, text: string}[]>
//       抽屉三个页签底部「导入预设」（data-fk pre-import）：走该库现成的导入（认格式、清洗、重名、上限、提示文字），不改当前选中 / 默认，不动草稿；
//       id = 来源列表里的那一套（重复跳过 = 已有的那套），界面展开并滚到它。一个文件失败只在它那项里报；只读 / 恢复中整个抛错。
//   canDeleteSource(info) → boolean                                           出厂的、Chat / 读书的 'default' = false（这一行滑不动、右键没有菜单）
//   deleteSourcePreset(kind, id) → Promise<boolean>
//       抽屉预设行右滑露出的「删除」（data-fk pre-src-del；鼠标右键菜单）：从对应的库里真的删掉，确认框、提示、连带处理都是那个库自己的——
//       RP = tab-preset.js removeRpPreset（问正则去向；是当前那套 = deleteCurrentPreset 切到别的，不是 = deleteOtherPreset 只删那条记录）；
//       聊天 = me-preset.js removeChatPreset（推「已处理到」、两种默认回退、会话上的清掉）；读书 = confirmDeleteBookPreset + deleteBookPreset（是选中那套就回到默认）。
//       草稿不动：勾来的条目和采样参数留着，来源显示成「（已经删掉的预设）」。false = 取消或那个库拒绝了（它已提示）；只读 / 恢复中抛错。
//       手势：能删的行上往右划（或它正滑开着）归这一行，往左划照旧切页签（drawer-swipe.js 的 yields 参数）。
//
// ── 别处 ──
//   state.js addPresetQuietly(body, name) → Promise<{id, name}>：往 RP 预设库加一套，不切过去、不提示、不重画。
//   state.js deleteOtherPreset(id) → Promise<boolean>：删一套不是当前的 RP 预设，当前预设和 global 不碰；拒绝条件同 deleteCurrentPreset。
//   mirror.js assembleEntries 多返回 preDraft；ui/backup.js importBackupFile 多一个可选参数 preDraft（只有从镜像恢复时传）。

// ═══════════════════════════ 补记：文风参考（开场白占位条目） ═══════════════════════════
// 用户 2026-12-31 定的。RP 拼装时多一种【占位条目】（和「角色设定」「聊天记录」同一类：预设页里一行占位标识，能拖、能开关，内容由程序填）。
// 【有意和酒馆不同】酒馆没有这个标记（酒馆遇到不认识的标记直接跳过，所以带着它导出回酒馆无害）。
//
// 标识：identifier = 'smalltalkStyleRef'，显示名「文风参考（开场白）」，marker: true，role system。
// 默认：【关着】（2026-12-31 晚用户改的，原来默认开）。预设的 prompt_order 里没有它的记录 = 不发，请求和没有这个功能时【逐字节相同】；
//   预设页照样画一条没勾的行（"虚拟"的一行，在「聊天记录」(chatHistory) 正前面），不往预设里写任何东西，没碰过它的人存储形状不变；
//   用户在预设页拖它 / 勾它时才把一条普通记录写进那套预设的 prompt_order（之后就按记录来；以前自己开 / 关 / 拖过的也按记录）。
//   下面说的「发」都指有开着的记录时。
// 内容 = 当前存档【完整记录】第 0 楼的当前文字（选中的那个开场白；手改过就是改后的；临时翻看 peek 的不算）。
//   第 0 楼不是角色的回复（比如导入的聊天以用户开头）/ 没有聊天记录 → 不发。
//   自带说明书卡（guide-card.js isGuideCard）→ 不发，pipeline 不传 styleRef：它的开场白是目录和按钮，不是行文。预设页那一行照常显示。
//   宏用变量的【副本】求值：开场白里的 {{setvar}} / {{incvar}} 不因为这一块多执行一遍。
//   文字处理（src/style-ref.js，纯函数）：去开头思考（同 promptContent）→ 去 HTML（下面）→ 宏替换 → 去 <% %> 模板块。【不跑正则】。
//   去 HTML：```html 等代码围栏里的整份 HTML、<style>…</style>、<script>…</script>、HTML 注释整段删；
//            标准 HTML 标签（div / span / p / br / img / table / details … 这类真标签）去掉标签、留里面的正文；
//            MVU 的 <UpdateVariable>…</UpdateVariable>、<StatusPlaceHolderImpl/> 整段删；
//            不是标准 HTML 标签的短标记（<status_panel>、<xx_yy> 这类等正则来渲染的）原样留着；多余的空行收成最多一个空行。
//            必须线性时间（卡作者能放大的计算：不许有能回溯爆炸的正则，长度有上限 STYLE_REF_MAX_IN，超出的截掉再处理）。
//   处理完是空的 → 不发。
// 包装（程序写死，STYLE_REF_HEAD；用户定的要求：一定写清这不是剧情、只是参考行文风格）：
//   以下是这段对话的开场白，只用来参考行文风格（人称、语气、篇幅、排版），不是当前剧情，不要复述、不要接着它往下写：
//   <文风参考>
//   …正文…
//   </文风参考>
// 什么时候发（不重复）：第 0 楼的原文【还在这一次的聊天记录里】就不发（占位条目是空的，和别的空标记一样不产生消息）；
//   第 0 楼不在了才发——三种原因：被隐藏、被外置记忆折叠掉（且没标「发原文」）、被上下文上限丢掉。
//   前两种拼装前就知道；第三种：先照常放历史，发现第 0 楼被上限丢了 → 给文风块留出预算后重新放一遍历史（可能多丢一两楼旧历史）；
//   留了预算文风块自己还是放不下（比上限还大）→ 只丢它自己，历史按没有它时的结果，拼装日志里说一句。
//   同样只丢它自己的还有两种（2026-12-31 复核后加）：它的 token 数超过「留给聊天记录的预算」的四分之一（STYLE_REF_MAX_SHARE = 0.25，
//     基数 = 没有文风块时聊天记录可用的预算）；放了它会挤掉本来放得下的 @深度 条目（作者注释、世界书 @深度、记忆表格那条）。没设上限时都不受影响。
//   没设上下文上限、第 0 楼在历史里的普通短对话：请求和以前【逐字节相同】。
// 接口：Assemble 多一个可选参数 args.styleRef = { text: string, src: Source }（text 是已包装好的整块；src.kind = 'styleRef'）
//   不传 = 和以前完全一样。哪一条是完整记录的第 0 楼，assemble 靠现成的 chatOffset / chatFloors 认，不另加参数。
//   占的预算记在 spent.fixed；留了预算后历史会一楼都不剩（连用户刚说的话都放不下）时，也算放不下，只丢文风块。
//   去 HTML 另外：<svg> 整段删；块级标签换成换行、单元格换成空格（不然两段会粘在一起）。
// 预设页：用户开关它，或者一次拖动后它不在「聊天记录」正前面了（挪的是它 / 挪走了聊天记录 / 把别的条目放到它俩中间）才写记录，
//   同时把定义补进这套预设的 prompts（和别的占位一样完整，Prepreset 当底子时才不会丢）。它没有「删除」，只有开关。
//   「拼装」页：单独一种色块 / 字数去向单列一行「文风参考」。
// 不影响：手机聊天、记忆压缩请求、书评、Clippings。Prepreset 里它照普通占位处理（不许因为它出错）。
// 不新增存储键（开关和位置就是预设 prompt_order 里的普通记录）。

// ═══════════════════════════ 补记：RP 页按角色卡的背景图 ═══════════════════════════
// 用户 2026-12-31 定的。优先级：用户给这张卡设的图 ＞ 卡 / 全局美化的样式 ＞ 主题 ＞ 默认。
//
// ── 2026-12-31 晚改（和下面不一样的以这里为准）：没设过的卡默认就用卡面图；窄屏抽屉的假亚克力 ──
// 存储键 `cardbg:<卡id>` 的四种状态（src/cardbg.js bgMode 认）：
//   1. 自动 'auto' = 没有记录；或只有拉条值 {blur?, light?}（没有 img、没有 mode）。这张卡没开「应用全局美化」（script-host.js trustedNow）且有头像 → 用头像；否则没有图。
//      头像【不存副本】：直接画 state.avatar，换头像跟着变；动图 / 大图原样画。
//   2. 用纯色 'plain' = {mode: 'plain'}：不要图，用主题自己的底。拉条值一起清掉。
//   3. 自选图片 'image' = {img, blur?, light?}：不管开没开全局美化都显示；旧版点「用卡面图」存下的副本也是这种，不迁移。
//   4. 明确用卡面图 'card' = {mode: 'card', blur?, light?}（2027-01-01 加）：开着全局美化时点「用卡面图」写下的，头像压过美化显示（也不存副本）；头像没了 = 没有图。
//      【打开全局美化那一下】（trustedNow 从否变是；card-bg.js 在 refreshCardBg 里自己比，setTrusted 每次都会叫它）记录是这种就删掉、回到自动，露出美化。
//      只在变的那一下清，切卡 / 刷新 / 普通重画不清；自选图片、用纯色不受影响。
//   light 的默认值：头像当背景 = −33（AVATAR_LIGHT），自选图片 = 0；blur 默认都是 0。等于自己那种的默认值就不写字段（所以自动状态里 light: 0 要写）。
//   坏记录（img 不对、mode 不认识、什么有效字段都没有）= 当没有 = 自动。不做总开关（用户定的）。
// 「卡设」页第一行三个按钮：选择图片 `cbg-pick` / 用卡面图 `cbg-card` / 用纯色 `cbg-plain`（「恢复默认」没了）。「用卡面图」：没开全局美化 = 回到自动，整条记录删掉；开着 = 写 'card' 标记（两种都把拉条值清回默认）。
//   开着全局美化时「用纯色」= 露出美化的样子。现在是哪一种 = .primary + aria-pressed：正画着头像（自动 / 'card'）时「用卡面图」算选中；自动但没图（开着全局美化 / 没头像）三个都不选中。没头像时「用卡面图」禁用；
//   自动、有头像、开着全局美化时按钮下面一句小字 `cbg-hint`「开着全局美化时默认不用卡面图」，按钮照样能点。拉条：有图画着才能用。
// 存取：setCardBg(cardId, {img} | {mode: 'plain'|'card'} | {blur?, light?}) → 给 img 去掉 mode、给 mode 去掉 img；clearCardBg(cardId) → 删掉记录 = 回到自动；
//   dropCardMark(cardId) → 记录是 'card' 才删，别的不动。
// 什么时候重新判断：切卡；renderAll 末尾（换头像、更新卡都经过它）；setTrusted（开关全局美化）。同一张卡、要画的图没变就什么都不做。
// 假亚克力：窄屏（≤ 900px）且有图画着时，#inspector 带 class has-card-bg、行内变量 --cbg-frost = 同一张图缩到 16 像素宽再放大的小图（约 25% 不透明，几 KB 的 data URL），
//   style.css 末尾把它铺在抽屉自己的底色【上面】= 面板色约 75% + 图 25%。不用 backdrop-filter / filter；拖动、开合只动 transform。固定压暗三分之一，不跟「明暗」「清晰度」走。
//   写在 @layer juttu-theme 里、不带 !important：压过主题自己的抽屉底图，压不过卡 / 全局美化。页签栏透一半；里面的框保持主题原来的底；--dim 往 --text 靠一半（底变花了，小字要更清楚）。
//   没图时 class 和变量都不在，和原来逐像素一样；宽屏不生效。page-guard.js KEY_OWN 登记了 #inspector 的这两样。
//
// ── 以下是第一版（存储形状、三个按钮以上面为准） ──
// 存储：新键 `cardbg:<卡id>` → CardBg = { img: string(data URL), blur?: number, light?: number }
//   blur「清晰度」= 模糊像素 0–20，默认 0 不写；light「明暗」= −100…100，0 = 原图，负 = 压暗、正 = 提亮，默认 0 不写。
//   图单独存、【不进卡记录】（卡记录会被列表整条读）。选图 = pick-image.js fileToPhoneImage(file, 'cardbg')：
//     静态图一律重压成 JPEG（长边超过 2048 先缩到 2048；透明处垫这张图不透明部分的平均色，整张透明用白），
//     动图（GIF、动态 WebP、APNG = 第一个 IDAT 之前有 acTL 块）原样、最多 5 MB（2026-12-31 复核后改，比手机壁纸严；已经存下的旧大图不迁移）。
//   类别 = 内容：跟着卡进整体备份（一键 / 完整都带，形态照 phoneimg 那类图）和镜像；恢复时本机这张卡已有图的不动，卡 id 在恢复时换了要跟着换；
//   删卡时一起删；导出单张卡 png / json 不带；清空所有数据时清掉；存储占用里算进去。读入容错：坏记录当没有，不能挡住页面。
//   只读页 / 恢复中拒绝写（抛带原因的 Error）。
// 显示（src/ui/card-bg.js，新文件）：#sheld 里、#chat 后面垫一层 #chat-bg（JS 建，不挪别的 DOM），图画在它上面，
//   模糊和明暗只作用在这一层（模糊时四周外扩，边缘不露底）；blob: 地址，不把 data URL 塞进样式。
//   有图时 #sheld 带 class `has-card-bg`：#chat 自己的背景透明、每一楼 .mes 的底【全透明】（用户定的，不做可调）、去掉阴影、留细边线；
//   楼里的前端卡 iframe / 消息里自己带底色的元素不动；字的颜色仍跟主题。
//   要压过卡和全局美化写的样式（含它们的 !important）：#chat 用内联 !important；.mes 的规则放进一个声明在最前面的层里带 !important
//   （照 style.css `@layer smalltalk-text-select` 的先例）。脚本自己塞的不透明铺满元素压不过，不管。
//   跟着"当前卡"走：切卡 / 进存档 / 草稿都按当前卡；没有当前卡 / 这张卡没设 → 摘掉层和 class，一切回到原样（没设图的人页面逐像素不变）。
//   Clippings 原貌窗口、手机壳里都不用这张图。
// 顶栏跟色：设图 / 拖明暗时把图缩小画到画布，取最上面约一成的平均色（算上明暗），交给 topbar-tint.js 当最上面一层的颜色；没图时不介入。
// 入口：右侧面板「卡设」页（tab-cardinfo.js）加一节「聊天背景」：
//   第一行三个按钮【平分一整行】：选择图片 `cbg-pick` / 用卡面图 `cbg-card` / 恢复默认 `cbg-reset`（都是 class="btn"）；
//   第二行两个拉条：清晰度 `cbg-blur`、明暗 `cbg-light`（没设图时两个拉条禁用；拖动时实时预览、停手后落盘）。
// 接口（实现者可在这一节里补细，别处不改）：
//   state.js / 新 store：getCardBg(cardId) → Promise<CardBg|null>；setCardBg(cardId, {img?, blur?, light?}) → Promise<void>；clearCardBg(cardId) → Promise<void>
//   card-bg.js：initCardBg()（app.js 末尾一行）；refreshCardBg()（当前卡或它的图变了时调）
// 实现时补的细（2026-12-31；和上面不一样的以这里为准）：
//   文件：src/cardbg.js（纯函数：键名、normalizeCardBg、shadeOf、averageColor）、src/ui/card-bg-store.js（上面三个存取函数 + cardBgBlocked() → 原因|null，写入走 patchPhone）、
//     src/ui/card-bg.js（画 + 「聊天背景」一节）。同一张卡重读要传 refreshCardBg({force: true})。state.js 新增 onCardApplied(fn)：每次 applyCardChat 之后通知。
//   【#chat 不写内联样式】：#chat 和 .mes / .mes_block / .mes_text 都写在 style.css 末尾 `@layer juttu-base { @layer smalltalk-card-bg { … !important } }` 里，一样压得过
//     卡和全局美化的 !important 和普通内联。内联的不行：脚本写 chat.style.background 会把我们那句连 !important 一起换掉；离开那张卡时 page-guard.js 也分不清内联里哪句是谁的。
//     压不过的只剩脚本写在元素上的内联 !important。page-guard.js KEY_OWN 登记了 #sheld 的 has-card-bg。
//   .mes_block / .mes_text（楼层自己的盒子）的底也透明：美化常把楼层底色写在它们上面。图靠上对齐（center top / cover）。明暗拉到头是 85% 的黑 / 白。
//   清晰度的拉条左右反着放（direction: rtl，值不变）：最右 = 0 = 最清晰。换图时清晰度 / 明暗留着，恢复默认才一起清。
//   备份：挂在 cards[] 那一项的 `bg` 字段（和 vars 一样）；镜像：角色卡/<卡名>（背景）.json。
//   topbar-tint.js：setImageTint([r,g,b]|null)；chatSurfaceColor()（原貌窗口取底色）量的时候临时摘掉 has-card-bg，量到的是没有图时的颜色。

// ═══════════════════════════ 补记：Prepreset 保存弹框（替换 / 另存） ═══════════════════════════
// 用户 2026-12-31 定的。「补记：Prepreset」里讲「保存 = 库里新的一套」的地方以这里为准。不新增存储。
//
// 弹框 pre-save-dialog 三行，前两行每行只能选中一个（选中 = .primary + aria-pressed），打开时都没选；两行各选了一个「确定」才能点：
//   第一行：「替换原本的「<原预设名>」预设」pre-save-replace｜「另存为新预设」pre-save-new
//   第二行：「保存到 RP / 聊天 / 书评预设库」pre-save-library｜「导出」pre-save-export
//   第三行：「取消」pre-save-cancel｜「确定」pre-save-ok。后退键 / Esc / 点框外 = 取消
// 四种组合：
//   替换 + 库：草稿的底子（baseId）那一套内容整份换成草稿的，【id、名字、建立时间不变】，草稿上的名字不用；引用它的当前选择 / 默认 / 会话都不用动。不再另问。
//     是当前在用的 RP 预设时马上生效、重拼。RP / 读书原来那套挂着的 extensions（自带的正则、酒馆助手脚本等）【留着】：草稿不带也不显示它们，跟着换掉就是悄悄删了。
//     顺序表里没有的定义草稿不带，换完就没了（RP「预设」页本来也看不见它们）。底子那套在复制之后又被改过的，以草稿为准。
//   另存 + 库：库里新的一套，不切过去（原来的行为）。
//   另存 + 导出：原来的导出。替换 + 导出：导出文件用原预设【现在】的名字，库不动。
// 「替换」灰着（文字「替换原本的预设」）= 底子是出厂默认，或者底子那套已经不在库里。
//   三个库里不许改写的只有出厂那份（BUILTIN_ID）：RP 的「内置默认预设」一改就另存成新的一套；聊天 / 读书改过的「默认」（id 'default'）在各自页面能改，所以也能换。
// 收尾：存进库 = 提示（「已替换《X》」/「已保存为《X》」）、清草稿和暂存、回选择页；导出 = 草稿留着；失败 = 提示原因，草稿留着、照常自动暂存。
//
// 接口：
//   prepreset-store.js  replaceTarget(draft) → Promise<PreSourceInfo|null>；savePreDraft(draft, {replace?: boolean})；exportPreDraft(draft, name?)
//   state.js            replacePreset(id, body) → Promise<{id, name}>   拒绝条件同切换 / 删除预设（presetBlocked：生成中、只读……），失败抛 Error
//   me-preset.js        replaceChatPreset(id, body) → Promise<ChatPreset>   变成「跟随现实时间」时先推「已处理到」；读书直接用 saveBookPreset
//   dialog.js           askPicks({fk, title, rows: {label, options: {text, value, fk, disabled?}[]}[], okFk, cancelFk, panelClass?}) → Promise<any[]|null>

// ═════════════════════════════ 补记：保险箱模式的备份（带密文 key）（2026-12-31；src/vault-backup.js、src/ui/backup.js、src/ui/mirror.js） ═════════════════════════════
// 给 key 设了密码（保险箱模式，只有网页版）的用户，备份带上【加密后的 key】，换设备后用当时的锁屏密码解开。主页面只搬密文，任何时候没有明文 key。
// 设计 docs/vault-plan.md H.4 / H.5，只做了「空设备原样收下」这条路：不合并进已有的保险箱（没有 vaultPending）、旧格式带 key 的备份不在锁屏上解。
//
// 备份对象（BackupFile）的两个可选顶层字段，成对出现：
//   vault      存储键 'vault' 的值原样（VaultBlob）
//   vaultList  {endpoints, imgsearch}：导出那一刻的公开缓存（llm-vault.js storeEndpoint / storeImgSearch 的形状：带 id、hasKey，没有 apiKey），和 vault 在一个事务里读
//   普通的 endpoints / imgSearch / selection 照旧带（没有 apiKey）；老版本页面不认识这两个字段 = 忽略。
//
// 导出：
//   · 完整备份：「带上 API key」的勾照旧在（默认勾着），勾着 = 带这两个字段，【不要求设密码】；仍可以另设密码给整个文件加密（容器头 hasKeys 为 false：里面没有明文 key）。
//     没设密码时文件名带「含加密的key」。一个 key 都没有时没有这个勾、不带。密文不像样（恢复那边不会收）时不带并说明。
//   · 一键备份：永远不带。「发送到…」：上次完整备份带了 key 才带。备份文件夹：写的就是上面的文件。
//   · 镜像：只进 KEYS_NAME「接口和key（加密）.json」一个文件，内容 = 普通备份的形状 {format: 'smalltalk-backup', version, exportedAt, cards: [], selection?, vault, vaultList}
//     （mirror.js vaultBackupObject；和旧的加密容器靠 format 区分，单独拿去「从备份恢复」也认）。不用 mirrorkeys（也不删它）。散文件、每日整包都没有。
//     开关 = 本机状态 cfg.vaultKeys（mirror-vault-on「一起备份」/ mirror-vault-off「不再备份 key」，后者删掉那个文件）；没点过 = 有 mirrorkeys（以前就在备份 key）就开，没有就关。
//     文件夹里原有的那份：密文和本机的一样 → 直接重写；不一样 → 先挪进「已删除」再写（只看 vaultId 不行：同一份备份恢复出来的两台设备 vaultId 相同，文件里的可能更新）。
//       例外：正是本机自己上次写的那份（本机状态 cfg.vaultMark = vaultId / 正文 iv / 包装 iv）→ 直接覆盖，不然每次改接口都往「已删除」里堆一份；恢复备份时先清掉这个记号（forgetVaultMark）。
//     明文 + 密文并存（设密码没做完，vaultForBackup 的 pending）：不写，原来那份留着；完整备份照带，提示「可能缺最近新加的接口和 key」。
//     明文模式下（「不再加密」之后；或接着用了别的设备的子文件夹）那个文件是带 vault 的那种 → 挪进「已删除」；有 mirrorkeys 的照旧写自己的加密文件（盐对不上，同样先挪走）。
//
// 恢复（整体备份文件、zip、备份文件夹、镜像 = 同一条路 importBackupFile → takeVault → doImport）：
//   校验（cleanVaultBlob，读进来的当不可信）：format / version 认识；vaultId、salt 16 字节，iv 12 字节，包装密文 48 字节；【恰好一份】密码包装；迭代 10 万～1000 万；
//     正文 base64 ≤ 16 MB；updatedAt 是日期；不认识的字段和包装丢掉。不过关 = 不恢复 key + 摘要里一句，别的照常。
//   收不收在恢复的写入事务里现读现判（planVaultRestore）：
//     本机没有任何接口（endpoints 和 imgsearch 都空；形状不认识的算「有」）、也没有 'vault' → 'vault' / 'endpoints' / 'imgsearch' 和其余写入同一个事务写下，零合并，
//       备份里的 endpoints / imgSearch 不再另外导入，其中 vaultList 里没有的（按地址 + 名字，missingFromVault）在摘要里逐个列出「没有恢复，要重新添加」；读回核对，不一致全部撤销。成功后这次页面加载当场变成「保险箱模式、没解锁」（vaultInfo），
//       selection 照常补（id 用 vaultList 里的）；最后弹 imp-vault-reload（稍后 / 重新加载）。重新加载 → 现成的锁屏；解锁后 refreshPublicCache 以保险箱的列表改正公开缓存。
//     否则 'vault' 一个字都不动，接口照原来的并集规则恢复（没有 key），摘要里说「本机已有接口」/「本机已经给 key 设过密码」。
//   本地版（server）：不收，说一句。旧格式（endpoints 里带 apiKey 的加密备份、镜像密码的 key 文件）恢复到保险箱模式的设备：key 不恢复（VAULT_RESTORE_NOTE），不变。

// ───────────────────────────── 补记：压缩失败的轮不挡折叠和合并（2026-12-31） ─────────────────────────────
// 规则全文在 src/memory-fold.js 文件头「压缩失败的轮」。存储没有新字段，失败轮每次照现有字段现算：
//   turnFailed(msg) → 有 memoryError、没有 memory、没标 memoryRaw、没被已换上的合并段覆盖的回复。
//   foldCut：失败轮算已处理（不挡切点），在切点之前时楼层进 fold.raw（和 memoryRaw 同一条路，照发原文；整轮隐藏的不进）。待压缩的轮照旧挡。
//   mergeGroups：失败轮是成员、占一个名额。待换上的段（memoryMerged.wait 有值）的成员因此可以是「有 memory」或「失败轮」；
//     换上时 memoryError 删掉、打 memoryIn。「补全 / 重试」不清已经在段里的失败轮的 memoryError。
//   mergeFingerprint：失败轮多记这一轮的原文（输入 + 回复的 content）；没有失败轮时和以前逐字相同。
//   合并请求：mergeSystem(len, {raw: true}) 多一句说明；失败轮那一行 = mergeRawRow(原文) = 「（原文）\n…\n（原文结束）」。没有失败轮时逐字节同以前，max_tokens 不变。

// ───────────────────────────── 补记：朋友圈回复用户不占上限（2026-12-31） ─────────────────────────────
// 用户定的：角色回复用户的评论不计入「同一条帖子下最多 REPLIES_PER_POST 句」——用户问的都要回。存储没有新字段。
//   计数 repliesBy：replyToOf(评论) === 'me' 的不算（有 to 用 to；旧数据按 re 现查，查不到 = 普通评论，照算）。直接评论帖子、回复别的角色照旧算。
//   点到：用户写的评论（回复 / 评论 / @）点到谁，说满了也照样排请求（replyTarget、mentionable）；角色写的评论点到谁，照旧要没说满。
//   写入 applyMomentActions：回复的那条评论是用户写的 = 不受上限拦（哪种请求都一样，含 round 和聊天以外的自动轮次）；别的评论 / 回复照旧。
//   每次请求最多几条不变（react / reply / mention 1 条评论或回复，round 合计 3 个）。
//   round 的说明那句改成「同一条朋友圈下你最多说 2 句话（之前说过的也算；回复<用户名>的评论不算在内）。」
//   用户 @ 到的那次（momentsView：kind 'mention' / 'reply'、那条评论是用户写的、candidates 认出它 @ 了这个角色）：说明里不给 [不发]，换成
//     「<用户名> @ 了你，这次必须回复这条：按你的人设和你们的关系写 [回复:编号:内容]（最多 1 条），想点赞可以另外加 [点赞:1]。」
//     模型仍回 [不发] / 没写出可用的：照旧（什么都不写、不重试）。

// ───────────────────────────── 补记：RP 楼层内容晚补（2027-01-01） ─────────────────────────────
// 进长存档时每一楼的「空壳」照旧一次全建（所以 #chat.children[i]、mesid、.mes 的个数和以前一样），但内容只先画最后一屏，其余晚一步补。不动任何存储。
// 实现在 src/ui/chat.js「楼层内容晚补」一节。
//
//   空壳（.mes.mes-pending）：.mes > .mes_block > .mes_head（名字、楼层号、「已隐藏」）+ 空的 .mes_text；酒馆那些属性（mesid / swipeid / ch_name / is_user / is_system）照写。
//     行上有内联 min-height（按原文长度估的；删楼后重画时用这一楼原来的真实高度）。没有 .mes_foot（操作按钮）、没有候选查看器、没有思考块，ui.rendered 里没有它。
//   补（一楼一次，不回收）：建 .mes_foot、按钮状态、候选查看器、paintBody（思考块 + 正则 + Markdown + 净化 + 前端卡占位），去掉 mes-pending 和 min-height。用补的那一刻最新的 state.chat。
//   什么时候晚补：一次从空的 #chat 画出 > LAZY_MIN（40）楼。
//     立刻画的 = 最后一楼 + 往上按估高凑够 1.2 屏；scrollChatToEnd 再把视野里的补齐。≤ 40 楼、逐楼追加的（发送、流式……）、已经画过的楼：和以前一样。
//   谁来补：① 滚动时视野里的同步补（scroll 事件里，画出来之前）；② IntersectionObserver，上下各 1.5 屏，一次最多约 12ms；
//     ③ 空闲时从下往上，一批最多约 12ms，用户刚滚动 / 打字（300ms 内）或正在生成时让路。最终所有楼都会补完。
//   补的时候稳住视野：拿视野里第一个已经画好的楼当参照，画完它的位置变了多少就把 scrollTop 加多少（followChatToEnd 用的 lastTop / lastHeight 一起挪）。
//
//   统一入口（要读 / 要改某一楼显示内容的代码先调；没有要补的时候什么都不做）：
//     ensureFloorDrawn(i) → 第 i 楼的行（没有 = null），返回时内容已经在；ensureAllDrawn()；drawFloorsInView() 视野里的都补上（跳转之后调）。
//     noteFloorHeights()：要整个清空 #chat 再重画之前调，记下每一楼现在的高度，重画的空壳用它（滚动位置不跑）。
//     floorShift()：到现在为止因为补楼自动加到 scrollTop 上的总量（滚完还要校正位置的代码用它分清「补楼挪的」和「用户滚的」）。
//   新写的代码要读旧楼的 .mes_text / .mes_foot，一律先经过这几个。
//
//   事件时机：没有变。我们进存档时本来就不按楼发 rendered 类事件（只有 CHAT_CHANGED；聊天只有 1 楼时加 first_message 那两个），
//     USER_ / CHARACTER_MESSAGE_RENDERED 只给新加的最后一楼发，那一楼从不晚补。所以补内容时不发任何事件。
//     MVU 的变量计算只读 state.chat，和楼画没画过无关。
//   直通脚本（「应用全局美化」）跑着时照样晚补，没有特例（用户定的）：它一上来直接翻旧楼的 .mes_text，会读到空的，那几楼就先没被它装饰；
//     补的时候正文节点放进页面，用 MutationObserver 盯聊天区的美化会自己跟上。酒馆默认也只加载最近 100 条，给酒馆写的脚本本来就要应付更早的楼不在页面上。
//     酒馆助手的 retrieveDisplayedMessage（按楼号取显示出来的 DOM）我们还没实现；以后实现要先 ensureFloorDrawn 那一楼。
//   逃生开关：localStorage smalltalk.eagerFloors = '1' = 全部立刻画（某张美化卡的旧楼样子不对时可以开它）。没有 IntersectionObserver 的环境也是。
//   测试开关：cookie smalltalk_test_eager_floors=1 = 全部立刻画（browser-tests/harness.mjs setNoBootPhone 默认放；lazyFloors(h, true) 去掉，环境变量 SMALLTALK_LAZY_FLOORS=1 = 整个脚本都不放）。

// ───────────────────────────── 补记：抽屉开合不改 body（2027-01-01） ─────────────────────────────
// 【规矩】别在聊天区的祖先（<html>、<body>、#layout、#sheld、#chat）上切 class。
//   为什么：有的卡的全局美化带 #chat .mes_text :not([class*="xx-"] *) 这种选择器——"没有哪个祖先的 class 里含某段字"。
//     祖先的 class 属性一变，浏览器就得把下面每个元素重新比一遍，等于整页样式全部重算，楼越多越慢（手机上一次要大半秒）。
//     普通卡碰不到，所以平时看不出来；页面上装了这种卡，每切一次就卡一次。
//   要标状态：标在【受影响的那个元素自己】身上；用属性（data-…）、不用 class。标在祖先上又用属性，比 class 好但仍不够（样式从 <body> 往下比一遍）。
//   免不了要标在祖先上的（切主题、换卡这种一次性的）可以，别用在用户会反复点、跟着手指走的操作上。
//   现在还有的（低频或不在聊天页的主要操作里，没改）：
//     <body>：drag-sorting（拖动排序的开始 / 结束各一次）、panel-collapsed（宽屏收起右侧面板）；
//     #sheld：has-card-bg（换卡、换背景；Clippings 取底色时摘下再装回）；#chat：smalltalk-manual（切手动模式）。
//
// 抽屉（窄屏的右侧面板）的状态，都是属性、不进存储：
//   data-drawer="open"     #inspector 和 #drawer-mask 上；收起 = 没有这个属性。以前是 <body> 的 drawer-open class，已删。
//   data-swipe-armed       #inspector：抽屉开着（窄屏 + 触屏），当前页预热图层
//   data-swipe-dragging    #inspector：正横着拖页签
//   data-swipe-peer        相邻那一页（.tab）：拖动中临时露出来。后两个 Prepreset 的抽屉（.pre-drawer / .pre-pane）也用
//   #inspector 上的三个登记在 page-guard.js KEY_OWN：离开 / 关闭全局美化时不当成脚本的改动撤掉。
// 查询和订阅只走 ui/drawer.js，别自己盯 DOM：
//   isDrawerOpen() → 抽屉开着没有（宽屏总是 false）；isPanelOpen() → 右侧面板看不看得见（窄屏看抽屉、宽屏看收没收）；
//   onDrawerChange(fn) → 抽屉开合、宽屏面板收起 / 展开之后在微任务里叫一声，返回取消订阅的函数；closeDrawer() 不变。
//   drawer-swipe.js 不导入 drawer.js：initDrawerSwipe({ …, isOpen, onOpenChange }) 由调用方给。
// 收起的抽屉仍用 visibility: hidden 藏（Tab 走不到、读屏不读）。量过 inert（一样让抽屉里的元素重算）和 content-visibility（打开时要从头画，最长一段更慢），都不如它。
// 主题文件：窄屏抽屉收着 = #inspector:not([data-drawer="open"])。以前装好的主题里写的是 body:not(.drawer-open) #inspector（bubble gum），
//   挂到页面上时换成新写法（theme-pack.js resolveThemeText），存储里的记录不改。

// ───────────────────────────── 补记：用户的总书评（2027-01-01） ─────────────────────────────
// 阅读器书末的总书评列表最下面多一行，用户自己写这本书的总书评（每本书都有这一行，和勾没勾角色无关）。上面「补记：读书评论」里和这里冲突的以这里为准。
// 存储：BookComments 多一个可选字段 userReview?: {text: string, at: number}（at = 写 / 改的时间）。没写 = 没有这个字段，形状和以前一样；清空保存 = 删掉它。
//   不放进 reviews：那里的键是卡 id。最长 20000 字（reading-comments.js USER_REVIEW_CHARS_MAX），超了截断；坏值读入时当没有。
//   跟着 bookcmt 进备份 zip 和镜像；恢复（mergeComments）：本机有就留本机的，没有才用备份的。删书一起删。
// 写：reading-comments-store.js setUserReview(bookId, text) → Promise<boolean>（'' = 删；书不在书架上 = false；只读 / 恢复中抛错，同那个文件别的写函数）。
// 发给模型：只有私聊勾了这本书的书评时，和「用户的备注」同样待遇、放在它前面（「对方写的总书评：…」），受 NOTES_MAX 管——
//   角色自己的总书评先占地方，再是它（放不下就整篇不带），剩下的才给段评和备注。写段评、写总书评的请求不带它。
//   listCommentedBooks 的每项多 userReview: boolean（「+」面板勾选列表的小字用）。
// 书架「书评」弹框的「查看」：那个角色的总书评 + 全部段评，都只读（段评按书里的先后，先画 200 条、其余点「显示更多」）；有其中一样就有这个按钮。

// ───────────────────────────── 补记：Alter（2027-01-02） ─────────────────────────────
// 手机桌面上单独一个应用（id 'alter'，名字 Alter）：用户和「另一个自己」聊天。对面照搬用户本人的口气；只喂用户亲手写的字。
// 纯逻辑 src/alter-data.js（会话判断以外的设置、条目）、alter-sample.js（取样）、alter-prompt.js（拼装）、alter-letter.js（信）；
// 读写 src/ui/phone/alter/alter-store.js；画面 alter-app.js。
//
// ■ 会话：手机记录里的一个特殊 PhoneSession：{id, cards: [], alter: true, messages…}，没有卡、没有 group。全手机最多用一个（alterSessionId）。
//   判断只有一处：phone-kind.js isAlterChat（会话和目录条目都认，条目上也有 alter: true）。别处不许看 .alter。
//   isPrivateChat / isGroupChat 对它都是 false，所以按那两个挑「好友」的地方本来就没有它；剩下直接遍历目录的地方逐个排除。
//   isOneToOne(s) = 私聊或 Alter（Sphinx 用：两边都能玩）。sessionCardsMissing 对它永远是 []（没有卡可缺，不会变成「只能看」）。
//   不发任何自动请求（phoneReply 的 auto 一律拒绝）；记忆整理 / 合并照会话的老规矩（是用户亲手发的请求带起来的）。
//   没有的：拍一拍、亲属卡、换头像、朋友圈、约定、主动消息、听歌那句、书评、关联存档。
// ■ PhoneRecord.alter?: {shown?: true, limit?: number, blocks?: AlterBlock[]}。三样都是默认 = 没有这个字段。
//   shown：图标出现过了。用户亲手写的三类字加起来 ≥ ALTER_APPEAR_CHARS（3000）时写上，之后永不去掉；界面上没有任何提示。
//     只在启动就绪后空闲时算（alter-store.js checkAppear），先内存里已有的、再读别的，够了就停；已经 shown 就不算。
//     出现 = phone.js addApp 把图标和画面当场建出来（没出现时 DOM 里什么都没有），位置是桌面第一个空格。
//     测试开关：cookie smalltalk_test_alter=1 = 当作已出现（不写存储；harness 不默认放）。
//   limit：三类素材一共最多多少字，1000–30000，默认 8000。
//   blocks：条目。默认七条，顺序 about（关于我，文字）/ how（怎么照，文字）/ chat / post / think（三类素材，占位）/ rules（程序规则，占位）/ history（聊天记录，占位）。
//     AlterBlock = {id, name, content, enabled}（文字）| {id, marker: id, enabled}（占位；和聊天预设不同：这里占位也能关）。
//     默认七条只能开关和挪位置，删不掉（读入时缺了补上）；about、how 能改字；用户能加 / 改 / 删自己的文字条目。
//     history 前面的拼成第一条 system，后面的拼进最后一条 system（同聊天预设）；history 关着 = 只带还没被回过的那几条用户消息。
// ■ 素材（AlterSample {chat, post, think: string[], total}）：三类各自按时间取最近的原话，旧的在前，一条一行（换行压成空格），单条截到 500 字。
//   chat「发消息时的习惯」：私聊 / 群聊里用户发的文字（不含 Alter 自己；表情、图片、转账、外卖、转发、Sphinx 卡片、Reading「发给…」带的书名和原文、纯网址不算）+ 用户在朋友圈写的评论；
//   post「发动态时的样子」：用户的朋友圈正文；think「思考的方式」：书里划线的备注、用户自己的总书评、RP 划线（Clippings）的备注。
//   份额 60% / 15% / 25%，用不完的按比例让给别的类。进应用时取一次放内存，之后不变；发请求时还没取过就现取。
//   原话不过宏（里面写着 {{user}} 也照原样发）。不带：RP 正文、手机个人资料（网名也不带，{{user}} = 「对方」）、别人的话、记忆。
// ■ 开场：startAlter(intro) = 存进 about 条目 + 建会话（intro 非空时也是第一个用户气泡，同加好友）+ 亲手发一次请求（intro 空着也发）。之后改 about 不发请求。
//   整个请求里一条 user 都没有时，末尾补一句 user「（对方还没说话，你先开口）」（很多接口不收只有 system 的请求）。
// ■ 信（「致 x 天后」）：
//   没到的：存储键 'alterletters' = {v: 1, letters?: AlterLetter[], done?: 信 id[]}。没有信也没有送到过 = 没有这个键。
//     AlterLetter = {id, sentAt, dueAt, text, images?: 图 id[]（phoneimg:，≤ 9）, stickers?: {id, name}[]（≤ 9）, video?: {id, type, bytes}}。文字 ≤ 5000 字，四样至少有一样。
//     done = 已经送到过的信的 id（送到过的信删了、清空了之后再恢复旧备份也不再来一次）。
//   视频：'altervid:<id>' = Blob，≤ 50 MB，一封最多一个。待遇同音乐：一键备份不带；完整备份跟着「带上音乐」那一项进 zip 的 videos/<id>.<扩展名>；镜像写「视频/」；恢复时同 id 跳过，没有信指着的不收。
//   寄出（sendLetter）：一个事务写「信 + 图 + 视频 + Alter 会话末尾一条 system『寄出了一封信』」。dueAt = 寄出那一刻按日历加 N 天 / 周 / 月（月末不够就是那个月最后一天），时刻不变。
//     写信弹框里有内容（文字 / 图片 / 表情 / 视频）时点遮罩外面不关（dialog.js openShell 的可选参数 keepOnBackdrop）；取消按钮、后退键、Esc 照旧关。
//   送到（checkLetters）：启动就绪、页面回到可见、进 Alter 应用时看一遍，没有定时器；不发请求、不看「自动消息」的开关。
//     到点的按 dueAt 先后，在一个事务里从 alterletters 挪成 Alter 会话末尾的消息：{id: 信 id, role: 'assistant', content: '[信]', at: dueAt, letter: {sentAt, dueAt, text, images?, stickers?, video?, opened: false}}。
//     没有 Alter 会话（删掉了）= 先不送。只读 / 停止保存 / 恢复中 = 这次不送，下次再看。
//   letter 消息不算「一批回复」（lastBatch 到它为止，不能重说）、不算「回过了」（freshUserMessages 跳过它）、不能编辑。
//   没打开的封数在目录条目上（letters），> 0 = 桌面 Alter 图标红点；markLetterOpened(消息 id) 把 opened 改成 true。普通回复的未读不进任何角标。
//   发给模型：[过去的你在 N 天前写给现在的信] + 正文 + [图片] / [表情:名] / [视频] + [信结束]（N 按日历天数）；图和视频的内容不发。「寄出了一封信」不发给模型。
//   清空聊天记录 / 删会话：已经到了的信连图和视频一起没；没到的不动。
// ■ 备份：phone.sessions 里有 Alter 会话，phone.alter = {shown?, limit?, blocks?}，phone.alterLetters = 'alterletters' 的内容；图跟着 phone.photos（同一个勾）。
//   恢复：本机没有 Alter 会话 = 原样加进来；有 = 并进那一个（按消息 id 或「角色 + 原文 + 时间」判重，按时间插进去，本机的一条不动），不会变成两个；
//     设置：本机没改过条目 / 上限就用备份的，改过留本机的，不问；shown 两边有一边有就有；没到的信按 id 取并集，本机已有、或本机 / 备份里已经送到过的不再加。
