// 「用户数据清单」：SmallTalk 存了哪些用户数据、每一种在导出 / 整体备份 / 恢复时怎么走。
// 只是一张登记表（代码 + 注释），运行时没有任何模块读它；test/data-inventory.test.mjs 拿它和代码的真实情况对账：
//   - 全局记录（'global'）里实际会出现的每个字段都必须在 GLOBAL_FIELDS 里登记，登记了的也必须真的存在；
//   - 标了「进整体备份」的字段，造一份非默认值走一遍「备份 → 恢复到空浏览器」，必须原样回来（或按登记的方式换算回来）；
//   - 标了「恢复时合并」的字段，各有一条合并的断言；
//   - 「当前在用的选择」（kind 'selection'）：导出的文件里没有它们，恢复到已有数据的浏览器时不管弹框怎么答都等于本机的，
//     空浏览器用默认值；设置（kind 'setting'）答「是」用备份的、答「否」是本机的。
// 所以以后加了新的全局字段却忘了想「导出 / 备份 / 恢复合并」，测试会失败并提醒你来这里登记。
//
// ── 新增一种用户数据时的检查清单 ──（CLAUDE.md 里由主代理统一写一份同样的清单，这里是代码旁边的那一份）
//   1. 字段放在哪：全局（跟着这个浏览器）还是卡 / 存档（跟着当前卡）？全局的，默认值要不要写？
//      「一条都没有时不写」的字段要加进 migrate.js 的 OPTIONAL_GLOBAL_KEYS，读档时容错（像 state.js 的 applyNotesFrom）。
//   2. 在这里登记一行：kind / backup / restore / fresh / export，说明写清「为什么」。
//   3. 想清楚它属于哪一类（规则的代码在 backup.js「全局记录的三类字段」一节）：
//        内容（kind 'content'，用户自己写 / 攒的）：恢复到已有数据的浏览器时永远取并集。
//          在 backup.js 的 unionContent 里加一类（判重规则写进那一节的注释），contentFromBackupOnly 里加上空浏览器的原样恢复，
//          summaryText 的 CONTENT_SUMMARY 里加一行。合并结果跟着新 global 在 ui/backup.js doImport 的写入事务里落盘，不用另外处理。
//        设置（kind 'setting'）：现在只有三样（backup.js SETTING_KEYS）。再加一样要先和用户确认——恢复时弹框只问一句「是否应用备份中的……」，
//          加进 SETTING_KEYS 后弹框文字（ui/backup.js SETTING_TEXT）和 backup.js SETTING_LABEL 也要加。
//        当前在用的选择（kind 'selection'：指向「现在用哪个」的东西、界面偏好、开关）：加进 backup.js 的 SELECTION_KEYS
//          （嵌在 memory 里的加进 MEMORY_SELECTION_KEYS）——导出时就不写进备份，恢复时永不从备份拿，空浏览器用默认值。
//   4. 恢复时形状不对（手改的备份）不能把页面弄坏：恢复前过一遍规范化，读档时（migrate.js normalizeGlobal）也要容错。
//   5. 单独导出导入（如果需要）：用什么格式、导入是合并还是替换。
//   6. 测试：test/data-inventory.test.mjs 会自动覆盖 1、3 的一部分；合并规则和单独导出导入要自己补用例。
//
// 字段说明：
//   kind    'content'    用户自己写 / 导入的内容（丢了就找不回来）
//           'setting'    设置项（丢了重新设一下就行）。全局记录里只有三样：外置记忆设置、上下文上限、世界书扫描设置
//           'selection'  「当前在用的选择」：当前用哪个预设 / 人设 / 接口和模型、开关、界面偏好。
//                        用户定的：整体备份「本质上是在导入数据，备份本身不包含当前在聊的用的这些」
//           'pointer'    （只用于 STORE_KEYS）能重建的引用 / 目录
//           'legacy'     旧版本留下的字段，现在不再使用或只在旧形状里出现
//   backup  'yes'      进整体备份
//           'no'       不进（写清为什么）
//   restore 恢复到【已有数据】的浏览器时：
//           'merge'      内容：和本机的取并集（backup.js unionContent）——不管弹框怎么答，本机已有的一条不删不改，备份里新的加进来，相同的跳过
//           'ask'        设置：弹框问「是否应用备份中的……」，答「是」才用备份里的；备份里缺失 / 形状不对 = 没有，本机的不动
//           'never'      永不从备份拿：保持本机的（当前选择；旧版本导出的备份里带着也忽略）
//           'none'       不处理（字段不在备份里，或旧形状里另有用途）
//   fresh   恢复到【空浏览器】（换新设备）时怎么回来：'same' 原样；'default' 不从备份拿，用默认值（写清默认是什么）；
//           'remap' 换算后回来；'none' 不回来（写清为什么）
//   export  有没有单独的导出 / 导入，在哪（没有就是 null）

/** @typedef {{what: string, kind: 'content'|'setting'|'selection'|'pointer'|'legacy', backup: 'yes'|'no', restore: 'merge'|'ask'|'never'|'none', fresh: 'same'|'default'|'remap'|'none', export: string|null, how?: string, mirror?: 'yes'}} InventoryEntry   mirror: 'yes' = 不进整体备份、但进镜像文件夹（别的都是：进备份的才进镜像）*/

/**
 * 全局记录（存储键 'global'，types.js GlobalRecord）的每个字段。
 * 整体备份导出 global 时去掉 kind = 'selection' 的字段（backup.js globalForBackup；memory 里的 modelRef 也去掉），其余原样带走。
 * （例外：聊天 / 记忆 / 手机用的「接口 + 模型」另以地址 + 模型名记在备份顶层 selection，恢复时只补本机空着的那几处，见 chatModel 那一条、backup-selection.js）
 * 恢复到已有数据的浏览器时（backup.js planBackupImport）：新 global 的底子永远是本机现在的 global（当前选择、不认识的字段都是本机的）；
 *   内容类字段换成「本机 + 备份」的并集（unionContent）；答了「是」时三样设置换成备份里的（applyBackupSettings）。什么都没变时 out.global 为 null（不写）。
 *   之后 ui/backup.js 在同一个写入事务里写下新 global，最后 state.js reloadGlobalFromStore 读进内存。
 * 空浏览器：内容和设置是备份原样（contentFromBackupOnly / freshBase），当前选择用默认值。
 * @type {Record<string, InventoryEntry>}
 */
export const GLOBAL_FIELDS = {
    activePresetId: {
        what: '当前用的是哪个预设（preset:<id> 的 id；null = 内置默认预设）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '导出时不写进备份；已有数据：保持本机的；空浏览器：恢复进来的预设里的第一个（备份导出时按建立时间排；一个都没有 = null，内置默认预设）',
    },
    preset: {
        what: '旧形状（多预设之前）的 global 里的预设本体。新形状的 global 里没有它（toGlobalV2 去掉），运行时 state.preset 指向当前预设',
        kind: 'legacy', backup: 'yes', restore: 'none', fresh: 'remap', export: '「预设」页：导出（酒馆预设 JSON）/ 导入预设',
        how: '只有旧形状的备份里才有：planBackupImport 把它当成备份里的又一个预设导入（legacyPreset），global 里不再保留。它是内容（一个预设），不是「当前选择」',
    },
    presetName: {
        what: '旧形状 global 里的预设名字。新形状里没有（预设名在 PresetRecord.name）',
        kind: 'legacy', backup: 'yes', restore: 'none', fresh: 'remap', export: null,
        how: '同 preset：旧形状的备份里它变成导入预设的名字',
    },
    books: {
        what: '额外导入的世界书 [{name, entries, enabled?: false, scope?: \'cards\', cards?: 卡id[]}]（不是角色卡内嵌的那本）。'
            + '后三个是开关 / 生效范围 / 绑定的卡，默认（启用、所有聊天）时不写（types.js ExtraBook、books.js）。'
            + '2026-12 另有可选的 byScript: 卡id（这本书是那张卡的脚本经世界书接口新建的；只有这种书脚本能整本删，见 ui/worldbook-host.js）——用户自己建 / 导入的书不写；'
            + '恢复备份时不换算（换了设备卡 id 对不上 = 脚本不能整本删它，只会更保守）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: '「世界书」页：每本书的「导出」（酒馆世界书 JSON，不带开关和绑定）；导入走拖文件 / 「存档」页的导入…（启用、所有聊天）；手机 Settings「和酒馆整体互通」：从酒馆整体备份 zip 导入（合并；开关和绑定按酒馆里的全局选中 / 卡绑定定） / 导出成酒馆目录结构的 zip（worlds/）',
        how: 'unionBooks：去掉 name、enabled / scope / cards、条目上的 book 之后内容相同的跳过（不管叫什么、开没开、绑给了谁），保留本机那本和它的开关、范围；'
            + '但备份里那本「只对指定的卡」绑定的卡换算成本机的卡 id 后并进本机那本的 cards（本机那本也是「只对指定的卡」时；摘要里的 booksRebound）。'
            + '内容不同而重名的两本都留，后一本名字加「 (2)」（世界书按名字找，名字不能重复），摘要里提醒可能重复发给模型。'
            + '新加进来的书 cards 按 planBackupImport 的 cardIdMap 换算（备份里的卡 id → 新 id，或判重后本机已有的卡），映射不到的丢掉——空浏览器也一样，所以登记成 fresh = remap。'
            + '三个字段类型不对的按缺省处理（books.js normalizeBookScope，经 migrate.js cleanBooks）。'
            + '不是对象的书 / 条目、entries 不是数组的书丢掉并计入跳过（读档时 normalizeGlobal 也清掉坏条目）',
    },
    globalRegex: {
        what: '单独导入的全局正则脚本',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: '手机 Settings「和酒馆整体互通」：从酒馆整体备份 zip 导入（settings.json 里的全局正则，合并）；导出 zip 不带',
        how: '导入走拖文件 / Meetup 页的导入…；没有单独导出（角色卡导出时只带卡自己的正则）。'
            + '恢复时 unionRegex：去掉 id、origin（运行时的标签）、disabled（开关状态）之后内容相同的跳过，保留本机那条和它的开关；id 和本机的撞了换新 id；不是对象的丢掉',
    },
    persona: {
        what: '当前人设 {name, description, remark?}（永远是当前那一项的副本，宏 {{user}} 和拼装只读名字和描述）。'
            + 'remark = 备注，只用来在列表上区分重名的人设，不发给模型；空备注时不写这个键（personas.js cleanRemark：非字符串丢掉、压成一行、最长 200 字）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: '「人设」页：批量 → 导出（酒馆人设备份文件，备注 ↔ title）/ 导入（合并）；手机 Settings「和酒馆整体互通」：从酒馆整体备份 zip 导入（settings.json 里的人设，含备注，合并、不切换当前人设）；导出 zip 不带',
        how: '和 personas 一起合并（unionPersonas → personas.js mergePersonas）：名字、描述、备注都相同的算重复（备注算内容，没有备注 = 空备注）；本机当前人设永远不变。'
            + '备份里只有一个出厂默认人设（User、没有描述、没有备注）时不加进来。空浏览器：有列表时变成列表第一项的副本（当前人设 = 第一个），只有一个人设时原样',
    },
    personas: {
        what: '多人设列表 [{id, name, description, remark?}]；只有一个人设时不写（OPTIONAL_GLOBAL_KEYS）。remark 见 persona',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: '「人设」页：批量 → 导出 / 导入（合并，personas.js mergePersonas）；手机 Settings「和酒馆整体互通」：从酒馆整体备份 zip 导入（合并）',
        how: '见 persona。导出前先 alignPersonas 把 persona 对齐进列表（因为 activePersonaId 不进备份，读的一方以列表为准）。'
            + '合并后仍只有一个人设（备份里的都是重复的）时不写这个字段，存储形状不变；有新增时本机原来那个变成第一项',
    },
    activePersonaId: {
        what: 'personas 里当前那一项的 id；只有多人设时才有（OPTIONAL_GLOBAL_KEYS）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '导出时不写进备份；已有数据：保持本机的当前人设（合并进来的人设只是加进列表）；空浏览器：列表里第一个',
    },
    notes: {
        what: '便签 [{id, title, body, done, createdAt, doneAt, ...}]；一条都没有时不写（OPTIONAL_GLOBAL_KEYS）。不认识的附加字段原样保留',
        // 界面精简（2026-11-22 用户定）：便签搬进「人设」页下方，按钮只留「删除已完成」，导出 / 导入按钮去掉了。
        // notes.js 的 notesToMarkdown / parseNotesMarkdown 还在（单元测试用），界面上没有入口；整体备份照旧带便签
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: null,
        how: 'mergeNotes 追加：标题（去首尾空白）+ 内容都相同的算同一条、跳过，不看是否完成（保留本机那条和它的完成状态）；id 撞了换新的；'
            + '备份里没有 / 不是数组 = 没有便签，本机的不动',
    },
    ideasMine: {
        // 【已删除（2026-12-22）】用户定的：Juttu 不再有「用户之间能看到彼此内容」的功能，手机里的 Ideas（公开的想法墙）整个删掉。
        // 当时存的是：Ideas 里「仅自己可见」的条目 [{id: p-…, content, author, tags, createdAt, updatedAt, unsent?}]（2026-12-05 起，内容类，进备份、恢复取并集）。
        // 处理（和 notesHideDone 退役时同一个做法）：仍在 migrate.js OPTIONAL_GLOBAL_KEYS 和 backup.js SELECTION_KEYS 里，
        // 所以本机存着的原样留着（没有代码再读写），新备份不带、恢复旧备份时不从备份拿、摘要里不提；「清空所有数据」整库清空时一起没
        what: '（已删除）以前手机 Ideas 里「仅自己可见」的条目 [{id: p-…, content, author, tags, createdAt, updatedAt, unsent?}]。Ideas 应用 2026-12-22 删掉了，没有代码再读写它；本机存着的原样留在全局记录里',
        kind: 'legacy', backup: 'no', restore: 'never', fresh: 'none', export: null,
        how: '导出时不写进备份（备份 / 镜像都不带）；恢复旧备份时备份里的 ideasMine 安静地忽略：已有数据保持本机的（本机有就还在），空浏览器不写（所以 fresh = none）；摘要里不提。'
            + '读档时当作不认识的字段原样带着（不再过容错），存储里没有时 state 上也删掉（OPTIONAL_GLOBAL_KEYS）。「清空所有数据」整库清空，自然包括它',
    },
    notesHideDone: {
        // 【已废弃】界面精简（2026-11-22）去掉了「隐藏已完成」开关：界面不再读写它，读到旧值忽略，也不主动清理已存的值。
        // 仍留在 OPTIONAL_GLOBAL_KEYS 和 backup.js SELECTION_KEYS 里：这样旧数据里的 true 照旧不进整体备份、恢复时不从备份拿
        what: '（已废弃）以前「便签」页的「隐藏已完成」开关；只认 true，不隐藏时不写（OPTIONAL_GLOBAL_KEYS）。现在界面上没有这个开关，读到旧值忽略',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '导出时不写进备份；已有数据：保持本机的；空浏览器：默认（不写）。没有任何代码再按它显示或隐藏便签',
    },
    globalVariables: {
        what: '全局变量（宏 {{setglobalvar}} 写的；运行时是 state.variables.global）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: null,
        how: 'unionVars 按键合并：本机没有的键加进来，本机已有的键（哪怕叫 constructor）保留本机的值；__proto__ / constructor / prototype 只从备份一侧过滤',
    },
    wi: {
        // 界面已隐藏，固定为酒馆默认（2026-11-22 用户定），只有扫描深度还可调；备份 / 酒馆 zip 带进来的其余四项也因此被忽略（worldinfo.js effectiveWiSettings）
        what: '世界书的全局设置（现在界面上只有扫描深度；递归、全词匹配、带名字、区分大小写固定为酒馆默认）',
        kind: 'setting', backup: 'yes', restore: 'ask', fresh: 'same', export: null,
        how: '弹框答「是」才用备份里的（不是对象 / 空对象 = 没有，本机的不动）',
    },
    manual: {
        what: '手动模式开关（手机 Settings）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '导出时不写进备份；已有数据：保持本机的；空浏览器：关',
    },
    model: {
        what: '旧版本的「聊天用的 Claude 模型别名」。现在由 chatModel 取代；运行时 state 上一直是 \'\'，每次保存都照写一个空串',
        kind: 'legacy', backup: 'no', restore: 'never', fresh: 'none', export: null,
        how: '它也是「聊天用哪个模型」，属于当前选择：导出时不写；旧备份里带着也忽略（不然读档时 migrateModelRefs 会拿它换算出一个 chatModel）',
    },
    memory: {
        what: '外置记忆设置 {enabled, keep, summaryLen?, mergeEvery?, table?, modelRef}（modelRef = 记忆压缩用的「接口 + 模型」；summaryLen = 每条摘要的目标字数，默认不写 = 60；'
            + 'table = 「记忆表格」开关，只认 true、关着不写（2026-12-11，memory-table.js）；'
            + 'tableMax? = 记忆表格每张表的行数上限 {表 id: 正整数}，一个都没填就不写（读到时 memory-table.js cleanTableMax 清一遍：坏值 / 不认识的表丢掉）；'
            + 'mergeEvery = 「每 x 条记忆再次压缩」，默认不写 = 不做（memory-fold.js mergeEveryOf：非正整数 = 不做，1–3 按 4，上限 200）；'
            + 'batch 界面已隐藏，固定 10（2026-11-22 用户定）：存储 / 备份里残留的 batch 值运行时被忽略，见 memory-fold.js）',
        kind: 'setting', backup: 'yes', restore: 'ask', fresh: 'remap', export: null,
        how: 'enabled / keep / summaryLen / mergeEvery 等是设置：弹框答「是」才用备份里的（不是对象 / 去掉 modelRef 后为空 = 没有）。'
            + '【modelRef（以及旧写法 model / openaiModel）是当前选择】：导出时从 global 里去掉；答「是」时也保留本机的；空浏览器：设置原样、modelRef 不写 = 读档时补默认引用（所以登记成 fresh = remap）。'
            + 'modelRef 空着时从备份补（2026-12-03）：备份顶层 selection.memory 记「接口地址 + 模型名」，规则同 chatModel（backup-selection.js）',
    },
    stableRandom: {
        what: '「拼装」页的「随机宏在同一个存档里固定结果」开关；只认 true，关着时不写（OPTIONAL_GLOBAL_KEYS）。酒馆没有这个设置',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '导出时不写进备份；已有数据：保持本机的；空浏览器：默认（关）',
    },
    promptCache: {
        what: '「拼装」页的「经 OpenRouter 用 Claude 时自动请它缓存开头」开关；默认开、不写，只有关掉时是 false（OPTIONAL_GLOBAL_KEYS）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '导出时不写进备份；已有数据：保持本机的；空浏览器：默认（开）',
    },
    chatModel: {
        what: '聊天用的「接口 + 模型」引用 {endpoint: 接口 id, model}',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: 'global 里的这个字段导出时不写进备份（以前另记的 refEndpoints 也不再写，旧文件里的忽略），恢复时也不从备份的 global 拿。'
            + '【空着时从备份补】（2026-12-03，backup-selection.js）：网页版、带了接口列表时，备份顶层 selection.chat 另记「接口地址 + 模型名」（不记 id、不含 key）；'
            + '恢复时接口合并完之后，只有本机这一处还没选（没有引用 / 指向不存在的接口 / 网页版里显示「还没选接口」的默认引用）才按地址指到本机同地址的接口，'
            + '已经选好且有效的一律不动、对不上地址的不填（ui/backup.js applyBackupSelection，global 和 phone 一个事务）。'
            + '备份里没有 selection（旧备份、本地版导出的）时：已有数据保持本机的；空浏览器不写 = 读档时补默认引用（网页版里显示「还没选接口」，本地版是 Claude Code）',
    },
    contextLimit: {
        what: '上下文上限 {mode, maxContext}（「拼装」页）',
        kind: 'setting', backup: 'yes', restore: 'ask', fresh: 'same', export: null,
        how: '弹框答「是」才用备份里的（不是对象 / 没有 mode = 没有，本机的不动）',
    },
};

/**
 * 全局记录以外的存储键（IndexedDB smalltalk / kv；键布局见 types.js「多卡多存档」）。和 GLOBAL_FIELDS 合起来就是「全部用户数据」的总目录。
 * 本地服务版的接口列表和 key 不在浏览器里，在服务端的 ~/.smalltalk/config.json，也登记在这里（键名用 'server:config.json' 表示）。
 * @type {Record<string, InventoryEntry & {key: string}>}
 */
export const STORE_KEYS = {
    meta: {
        key: 'meta', what: '存储的版本号和「当前是哪张卡」（StoreMeta）',
        kind: 'pointer', backup: 'no', restore: 'none', fresh: 'remap', export: null,
        how: '能重建，不进备份；恢复到空浏览器时 ui/backup.js 按 plan.target 切到备份里原来的当前卡和存档',
    },
    writer: {
        key: 'writer', what: '写者令牌（2026-12-02）：最近一次把写入权顶过来（steal）的页面写进来的随机串（store.js 文件头「写入闸门」第 2 条）',
        kind: 'pointer', backup: 'no', restore: 'none', fresh: 'none', export: null,
        how: '不是用户数据：只用来让被顶走的旧页面的写事务自己中止。平时不存在（没人 steal 过就不写）；不进备份，恢复时不动；「清空所有数据」时跟着删',
    },
    card: {
        key: 'card:<cardId>', what: '角色卡（CardRecord：卡本体 + 头像 + 停在哪个存档）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: 'Meetup 页：卡的导出（酒馆 PNG / JSON）；导入走拖文件 / 导入…；手机 Settings「和酒馆整体互通」：从酒馆整体备份 zip 导入（合并） / 导出成酒馆目录结构的 zip（characters/）；「脚本」页：单个脚本 / 文件夹的导出导入（酒馆助手脚本 JSON）',
        how: '恢复时换新 id；内容相同（cardSig，不看卡自带世界书的开关 card.worldDisabled）的不新建，存档并进已有的卡，本机那张的开关不动；开关跟着卡记录进备份，不进导出的酒馆卡。'
            + '酒馆助手脚本（card.scripts，2026-11-23 第 1 期加、第 2 期起运行；缺省 = 跟着 raw，见 types.js Card.scripts、src/scripts.js）是卡内容的一部分：'
            + '跟着卡记录进整体备份；判重时算内容（代码、名字、开关 enabled 都算，和卡自带正则的 disabled 一样——它们都写在卡文件里），用 cardScripts 的值比，'
            + '「没改过、跟着 raw」和「写了但一样」判成同一张卡；新加进来的卡先规范化（不是数组的删掉、坏条目丢掉）。'
            + '导出卡（PNG / JSON、酒馆目录 zip）时合并回 data.extensions.tavern_helper，没改过的卡和原文件逐字相同；从酒馆 zip 导入时跟着 raw 自然带进来。'
            + '单个脚本 / 文件夹另有导出导入（「脚本」页，酒馆助手的脚本文件格式）。不发给模型；前端卡读不到。'
            + '脚本运行时写的变量不在这里，在 cardvars:<cardId>（见 STORE_KEYS.cardvars）',
    },
    cardvars: {
        key: 'cardvars:<cardId>', what: '每张卡的酒馆助手运行时数据（types.js CardVars：角色卡变量 character、脚本变量 scripts[脚本 id]，以后还有前端卡的 localStorage 小设置 storage）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '2026-11-23 第 2 期加。三个字段默认不写，都没有时整条不存在。进整体备份：挂在备份文件里卡那一项的 vars 上（backup.js buildBackup）。'
            + '恢复时卡是新建的 → 整条带过来（卡 id 换算成新的，所以登记成 fresh = remap）；卡和本机已有的判成同一张（cardSig，不看 cardvars）→ '
            + '按键取并集、本机已有的键保留本机的值（character 按变量名，scripts 先按脚本 id 再按变量名，storage 按键；cardvars.js unionCardVars，'
            + '和全局变量一个规矩），在恢复的写入事务里做；备份里判成同一张的两张卡各带一份时也按键并起来。'
            + '读入容错 normalizeCardVars：不是对象 = 没有，坏字段丢掉，变量值过 vars-ops.js sanitize。删卡时和卡在同一个事务里删；同名卡「更新」时保留（卡 id 不变）。'
            + '没有单独的导入导出；导出卡时【不写回】卡文件（运行时状态不随分享的卡走；卡文件里的 tavern_helper.variables 和脚本的 data 只当初值）。'
            + '不发给模型；只有这张卡的前端卡和脚本读写得到（frame-host.js 的变量作用域）',
    },
    cardbg: {
        key: 'cardbg:<cardId>', what: 'RP 聊天页这张卡的背景图（2026-12-31，types.js「补记：RP 页按角色卡的背景图」）：CardBg {img?: data URL（自选图片）, mode?: "plain" 用纯色 | "card" 开着全局美化也用卡面图（都不存图）,blur?（清晰度：模糊像素 0–20）, light?（明暗 −100…100）}。没有这条 = 自动（没开全局美化就拿卡的头像当背景，不存副本）；默认值不写字段',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '单独一个键、不进卡记录（卡记录会被整条读）。进整体备份（一键 / 完整都带）：挂在备份文件里卡那一项的 bg 上（backup.js buildBackup；没设就没有这个字段）。'
            + '恢复时卡是新建的 → 整条带过来（卡 id 换算成新的，所以登记成 fresh = remap）；卡和本机已有的判成同一张 → 本机这张卡没设过才用备份的，设过的不动，'
            + '在恢复的写入事务里现读现写、读回核对、出错一起撤。读入容错 cardbg.js normalizeCardBg：图不是 png / jpeg / webp / gif 的 data URL、mode 不认识 = 整条当没有。'
            + '进镜像（角色卡/<卡名>（背景）.json）。删卡时和卡在同一个事务里删；同名卡「更新」时保留（卡 id 不变）；导出单张卡 / 酒馆 zip 不带；「清空所有数据」整库清空时跟着没。'
            + '不发给模型；给前端卡 / 脚本的接口里没有它',
    },
    chat: {
        key: 'chat:<cardId>:<chatId>', what: '存档（ChatRecord：消息、局部变量、名字、作者注释 authorNote（默认值时不写）、划线 highlights（没有时不写）、记的人设 personaId（没有时不写）……）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: 'Meetup 页：存档的导出 / 导入（酒馆 .jsonl；作者注释在头的 chat_metadata.note_*）；手机 Settings「和酒馆整体互通」：从酒馆整体备份 zip 导入（合并） / 导出成酒馆目录结构的 zip（chats/<卡文件名>/）',
        how: '恢复时换新 id；名字 + 消息 + 变量 + 作者注释相同（chatSig）的跳过——作者注释只在不是默认值时才参与比较，所以没有作者注释的存档（含旧备份）判重和以前一样；'
            + '新加进来的存档的作者注释先规范化（坏值回默认）。'
            + '作者注释（2026-11-22 加，types.js ChatRecord.authorNote）是存档内容的一部分：跟着存档进整体备份、跟着 .jsonl 往返；'
            + '会发给模型（按它的位置 / 深度 / 频率插进拼装结果，assemble.js）；前端卡读不到也改不了它（frame-host.js 不提供接口，这次有意不做）。'
            + '角色卡专属注释、默认作者注释（酒馆 settings.json 里）没做，不存。'
            + '外置记忆的摘要（ChatMessage.memory）和再压缩的合并段 / 覆盖标记（memoryMerged / memoryIn，2026-11-23 加，规则见 memory-fold.js 文件头「合并段」）'
            + '都挂在消息上：跟着存档进整体备份、参与 chatSig 判重（只差合并状态的两个存档不算重复）、跟着 .jsonl 的 extra.smalltalk 往返；'
            + '「原文改过」（memoryStale，2026-11-29 加：压好之后原文被手动编辑 / 被脚本改过）也挂在消息上、跟着备份和 .jsonl 往返，但【不参与】chatSig（只差这个标记算同一个存档，本机的为准），'
            + '不发给模型，前端卡和脚本读不到；读档时挂在没压好的楼上的删掉；'
            + '「这一轮发原文」（memoryRaw，2026-12-08 加：「记忆」页点状态标识手动定的，那一轮即使有摘要也发原文）也挂在消息上、跟着备份和 .jsonl 往返、'
            + '参与 chatSig（和摘要一样是存档内容），前端卡和脚本读不到；读档时坏值和挂错地方的删掉；'
            + '「记忆表格」的改动（memoryTable = 压缩模型交回的、memoryTableEdit = 用户在「记忆」页手改的，2026-12-11 加，memory-table.js）也挂在回复上：'
            + '跟着备份和 .jsonl 的 extra.smalltalk 往返、参与 chatSig、分支时跟着消息走、删楼时跟着没，前端卡和脚本读不到；表格本身不另存，从各楼的改动现算（tablesOf），'
            + '开关开着时会发给模型（单独一条，插在最后一条消息之前）；'
            + '会发给模型（记忆块）；前端卡读不到（getChatMessages / getContextSnapshot 不给 memory 一类字段）。读档时 normalizeMerged 清掉坏段和孤儿标记'
            + '（按旧规矩存下的、成员跳过隐藏回复的已换上的段先升级再判断）。隐藏标记（hidden）不碰记忆：隐藏的楼已有的摘要照旧发。'
            + '楼层变量（ChatMessage.variables，酒馆助手的 message 作用域，2026-11-23 第 2 期加）挂在消息上：跟着存档进备份、参与 chatSig、'
            + '跟着 .jsonl 的 variables 往返；不发给模型，前端卡和脚本读写得到。'
            + 'MVU 变量（2026-12，src/mvu.js，types.js「MVU 变量」）【不是新字段】：就写在这一楼当前候选的楼层变量里（stat_data / schema / initialized_lorebooks / display_data / delta_data），'
            + '所以备份、镜像、分支、chatSig、.jsonl 往返全跟着楼层变量走，形状和真 MVU 一样（导出去真 MVU 认得，导进来接着算）；只对用 MVU 的存档写，不用的存档一个字段都不多。'
            + '划线（ChatRecord.highlights，2026-11-28 加；types.js「划线」、src/highlight.js）：【内容】，挂在存档记录上、不挂在消息上（消息对象的形状不变），'
            + '一条都没有时不写这个键。只记位置（第几楼、第几个候选、原文的第几个字）不存文字。跟着存档进整体备份；'
            + '恢复时【判重不看划线】（chatSig 和划线功能出现之前逐字相同，2026-11-28 用户定的）：备份里的存档和本机的除划线外完全相同 → 不新增存档，'
            + '备份里的划线并进本机那个（backup.js planBackupImport 的 highlightMerges → ui/backup.js doImport 的写入事务里现读那条记录、mergeChatHighlights 只换 highlights，'
            + '消息 / 变量 / 作者注释 / 名字 / updatedAt 不动，目录 hl 跟着重算；读回不一致时整条换回写之前的）。并集：位置相同（两端楼 / 候选 / offset、整楼标记）算同一条、保留本机的，'
            + '本机没备注而备份有就补上；本机的一条不删不挪；撞 id 换确定的新 id（highlight.js mergeHighlights）。没有新东西可并就不写，所以同一份备份导两遍第二遍全是跳过、零写入。'
            + '备份里两个除划线外相同的存档（都不在本机）：进来第一个，划线取并集。当前存档被并入时 state.js adoptRestoredHighlights 让内存跟上。'
            + '新加进来的存档的划线按它的消息清洗（越界 / 坏的丢掉）；并进来的同样先清洗。读档时（state.js applyCardChat）同样清洗。'
            + '【不发给模型】（拼装只读消息）；【前端卡和脚本读不到】（getChatMessages / getContextSnapshot / 推给脚本沙箱的副本都只有消息）；'
            + '【不进 .jsonl】（serializeChatFile 不读它；酒馆没有对应的东西），所以「导出存档 → 再导入」会丢掉划线；酒馆 zip 导入导出同样不带。'
            + '单独的导出（摘抄导出）以后再做。'
            + '记的人设（ChatRecord.personaId，2026-12-08「人设跟着存档走」，types.js ChatRecord.personaId）：性质是「当前选择」（这个存档里最后用的哪个人设），'
            + '但存在存档记录上，所以跟着存档进整体备份；默认不写（没记过、只有一个人设时都没有这个键）。切到存档时记的人设还在就把当前人设换成它（state.js applyCardChat），'
            + '读入容错：不是非空字符串 / 指向不存在的人设 → 当没有。恢复时【不参与判重】（chatSig 不看它，只差它的存档算重复、本机的为准）；'
            + '新加进来的存档按人设的内容换算成本机的 id（personas.js remapChatPersonas：人设恢复时判重 / 换新 id），换算不上就去掉这个键；空浏览器同样换算（id 不变）。'
            + '.jsonl：有记录就写成酒馆的 chat_metadata.persona = smalltalk-<id>.png（和人设文件导出的键同一个公式），导入只认这种形状；'
            + '酒馆 zip 导入按 settings.json 的头像文件名换算。不发给模型，前端卡和脚本读不到',
    },
    index: {
        key: 'index:<cardId>', what: '每张卡的存档目录（名字、楼数、时间、划线条数 hl——有划线才写），切换时只读它',
        kind: 'pointer', backup: 'no', restore: 'none', fresh: 'remap', export: null,
        how: '能从存档重建，不进备份；恢复时为新卡新建、为并进的卡补条目（buildIndex / mergeIndex）。hl 给摘抄页挑出有划线的存档用（migrate.js indexEntry），重建时跟着重算',
    },
    preset: {
        key: 'preset:<presetId>', what: '保存下来的预设（PresetRecord）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: '「预设」页：导出（酒馆预设 JSON）/ 导入预设；手机 Settings「和酒馆整体互通」：从酒馆整体备份 zip 导入（合并） / 导出成酒馆目录结构的 zip（OpenAI Settings/）',
        how: '恢复时换新 id；本体一字不差的跳过，同名不同内容的加「 (2)」。'
            + '酒馆写进预设的连接信息（反代地址 / 密码、附加请求头……）在所有入口去掉、打开页面时从存储里删掉、所有导出出口再去一遍（types.js PresetRecord「预设本体的清洗」）',
    },
    endpoints: {
        key: 'endpoints', what: '网页版（direct）的接口列表和 API key（{version: 2, endpoints}）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: null,
        how: '不按键原样搬：经 llm.js exportEndpointsForBackup 进备份的 endpoints 字段（带 key 时整个文件强制加密）；'
            + '恢复时 planEndpointImport：按地址分组，备份里带 key 的先给本机同地址没 key 的各补一个，剩下的抵掉本机已有条数后多出来的新建（同地址多个 key 都保留，恢复两次不增多）。'
            + '每个接口可选的 modelCtx（模型 → 服务端实际上下文，2026-12-08，拉模型列表时顺带记下）随接口进备份，新建时和模型名单一起写回；同地址的已有接口不动。可选的 autoModels（只在关掉时是 false，= 启动时不自动刷新这个接口的模型列表，2026-12-20）同样随接口进备份、新建时写回',
    },
    vault: {
        key: 'vault', what: '保险箱的密文（2026-12-11 第 ② 阶段，只有网页版、给 key 设了密码时才有；types.js「保险箱」）：VaultBlob {format, version, vaultId, updatedAt, wraps, body}，'
            + '正文是「接口地址 ↔ key」表（接口 + 图片搜索接口，含 key），用随机数据密钥加密，数据密钥再用密码（PBKDF2 300 万次）包一层。有它 = 保险箱模式：endpoints / imgsearch 两个键只是不含 key 的公开缓存',
        kind: 'content', backup: 'yes', restore: 'none', fresh: 'same', export: null,
        how: '不按键搬（不在 isBackupKey 白名单里）：完整备份勾了「带上 API key」时，密文原样进顶层的 vault 字段（旁边 vaultList = 同一时刻不含 key 的公开缓存，带 id），不要求另设密码；'
            + '一键备份永远不带，「发送到…」看上次完整备份带没带 key；镜像里只写进「接口和key（加密）.json」一个文件（开着「一起备份」才写），散文件和每日整包都没有（2026-12-31，src/vault-backup.js，types.js「补记：保险箱模式的备份」）。'
            + '恢复：本机没有任何接口（含图片搜索接口）也没有密文 → 三个键在恢复的写入事务里一起原样写下，重新加载后在锁屏上输当时的密码；否则一个字都不动、摘要里说一句（restore 写 none：不合并、不问）。读入的密文当不可信数据严格校验，坏的只是不恢复 key。'
            + '除了恢复，只在启动锁屏上、保险箱封存之前写入 / 删除（设密码、改密码、不再加密、补完迁移，src/vault-migrate.js），之后每次保险箱改了表和公开缓存在同一个事务里重写；「清空所有数据」时跟着删。'
            + '不发给模型；沙箱里的前端卡和脚本碰不到；主页面读得到但解不开（数据密钥只在保险箱 iframe 的内存里）',
    },
    imgSearch: {
        key: 'imgsearch', what: '用户自己加的图片搜索接口和它们的 key（{version: 1, list: [{id, name, url（地址模板，{q} / {key}）, host, keyIn, keyPrefix?, headerName?, path, note?（「擅长什么」，2026-11-30，写进给角色的搜图规则；判重不看）, apiKey?, off?}]}；2026-11-29，types.js「图片搜索接口」）。'
            + '两种版本都存在这个浏览器里（请求是页面直接发的，不经本地服务端）；没加过 = 没有这个键',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: null,
        how: '不按键原样搬（键名故意不以 phone 开头，不在 isBackupKey 的白名单里）：经 imgsearch-store.js exportImgSearchForBackup 进备份顶层的 imgSearch 字段，'
            + '跟着「接口和 key」那一套：带 key 时整个文件强制加密，不加密的文件里去掉 key（字段名 apiKey，自检查得到）；明文备份里出现的 key 恢复时丢掉。'
            + '恢复时 planImgSearchImport：同样的一条（地址模板、key 放法、请求头、位置都相同）只在本机没 key 时补 key；新的加在最后、【开关关着】（开关是当前选择，不从备份拿；id / host 本机重算）。'
            + '只能在 Chat →「Me」→「接口」的表单里手动加，酒馆 zip、卡、预设的导入都碰不到它；沙箱里的前端卡 / 脚本读不到',
    },
    serverConfig: {
        key: 'server:config.json', what: '本地服务版的接口列表和 API key（服务端 ~/.smalltalk/config.json，不在浏览器里）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: null,
        how: '只有名字、地址、模型名单（和可选的 modelCtx）进备份（页面读不到服务端的 key，有意的隔离）；恢复规则同 endpoints',
    },
    // ── 手机（2026-11-28 手机第一步；契约 types.js「手机第一步」，纯逻辑 src/phone-data.js / src/phone-backup.js，读写 src/ui/phone/phone-store.js）──
    // 'phone' 这一条记录里三类都有，所以按「这条记录里的哪一部分」分三行登记（key 相同）
    phone: {
        key: 'phone', what: '手机这一层的小记录（PhoneRecord）里的【内容】：聊天预设库 presets（2026-12-05 起是多套，每个会话各选各的；含改过的「默认聊天预设」，id \'default\'，没改过就不在数组里；预设上只有正文：条目 blocks（2026-12-08 起；旧的 system / traits / format 读入时迁移成条目）/ 数字 / timeHint / params，规则开关不在这里了）、表情库目录 stickers（名字、文件夹；图在 phoneimg:*）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: '表情包：单独导出 / 导入一个 JSON 文件（{format: \'smalltalk-stickers\', version: 1, stickers: [{name, desc?, dataUrl}]}，导入 = 并集；「导入」还认别人分享的「名字:图片网址」列表 .json / .txt / .docx，确认后把图下载下来按普通表情存，不新增存储字段）；'
            + '聊天预设（2026-12-05）：一次导出一套 {type: \'smalltalk-phone-preset\', version: 2, name, preset: {正文}}（phone-presets.js；只有条目 / 数字 / 开关 / 采样参数，没有任何连接信息），导入认这个格式的 version 1 / 2 和另一个手机聊天应用导出的聊天预设（__nuojijiChatPreset，phone-preset-import.js；2026-12-08）（酒馆 / RP 预设拒收），同名且内容相同跳过、不同自动加后缀',
        how: '第一次真写东西时才建这条记录；可选字段规范化后是空的就不写。进备份的顶层 phone 字段（phone-backup.js phoneForBackup）。'
            + '恢复时并集（planPhoneImport）：聊天预设去掉 id / 名字 / 时间后内容相同的跳过（会话的 presetId 换算到本机那套），撞名加「 (2)」；id 本机没用过就照用，用过了换新 id；'
            + '备份里改过的默认：本机的默认没改过（等于出厂）→ 直接当本机的默认；改过且不同 → 作为普通预设加进来（「默认聊天预设（来自备份）」），不改本机的默认；'
            + '表情按图片（dataUrl）判重，相同的保留本机的名字和描述，撞名加「 (2)」。空浏览器：原样（备份里的 \'default\' 还是默认）。'
            + '旧数据（2026-12-05 以前）预设上的规则开关（stickers / webImage / webPage / rules）读入时搬到 PhoneRecord.rules（见 phoneChat 那一行），预设上不再保留。'
            + '会发给模型的：聊天预设的文字；表情只发名字（描述不发，用户定的）。图片永远不发。前端卡和脚本读不到',
    },
    phoneWallpaper: {
        key: 'phone', what: 'PhoneRecord.wallpaper：手机的三张壁纸 {lock?, home?, chat?: 图片 id}（锁屏、桌面、聊天背景（2026-11-29 加的，所有会话共用）各一张，各自可以没有 = 用主题自带的；可以是动图）',
        kind: 'setting', backup: 'yes', restore: 'ask', fresh: 'same', export: null,
        how: '备份里每张图内联成 {dataUrl, w?, h?}（动图原样）。已有数据：备份里的和本机的不同才算一样可以应用的设置，并进「是否应用备份中的……」那句问话（问话里叫「手机壁纸」），'
            + '答「是」按位置换（备份里没有的位置不动），换下来的旧图在同一个事务里删掉。空浏览器：直接用备份的。它不在 global 里，所以不在 backup.js SETTING_KEYS 里',
    },
    phoneProfile: {
        key: 'phone', what: 'PhoneRecord.profile：手机里的个人资料 {name?: 网名 / 昵称（不是真名）, signature?: 个性签名, avatar?: 头像的图片 id}（2026-11-29：手机不再用 RP 的人设）',
        kind: 'setting', backup: 'yes', restore: 'ask', fresh: 'same', export: null,
        how: '备份里是顶层 phone.profile，头像的图内联成 avatar: {dataUrl, w?, h?}（图丢了就不带头像）。空浏览器：直接用备份的。'
            + '已有数据：备份里有、且和本机的不同（名字、签名、头像的图有一样不同；phone-backup.js profileChanged）才算一样可以应用的设置，并进「是否应用备份中的……」那句问话（问话里叫「手机个人资料」），'
            + '答「是」整份换成备份的，换下来的旧头像图在同一个事务里删掉；和壁纸跟着同一个回答。不在 global 里，所以不在 backup.js SETTING_KEYS 里。'
            + '会发给模型：网名（{{user}}，没有就是固定的「对方」，不读 RP 的人设）和个性签名（phone-data.js phonePersona）；头像的图不发。前端卡和脚本读不到。'
            + '头像的描述 avatarDesc（2026-11-29，types.js「头像」：换头像时自动让手机用的模型看一眼写的一句话，界面上哪都不显示）跟着个人资料走：进备份（phone.profile.avatarDesc，头像的图丢了就不带），'
            + '判重 / profileChanged 不看它；每次请求作为「关于我」里的一行「头像：…」发给模型。'
            + '拍一拍的后缀 patSuffix（2026-12-09，types.js F4：别人拍我时显示在后面的字，默认不写）同样跟着个人资料走：进备份、profileChanged 比它；只写进拍一拍通知（历史里那一行会发给模型），不进「关于我」',
    },
    phoneChat: {
        key: 'phone', what: 'PhoneRecord.rules：「规则」一节的十个开关（2026-12-15 加了 quote：引用消息） {sticker?, transfer?, takeout?, appoint?, avatar?, moment?, member?, quote?, webImage?, webPage?: false}（只写关掉的，全开 = 没有这个键）；'
            + 'PhoneRecord.defaultPresetId：私聊默认的聊天预设 id（不写 = \'default\'；指向的那套不在了读入时丢掉）（2026-12-05：规则开关从预设里搬出来成了全局设置，切预设不跟着变）；'
            + 'PhoneRecord.groupDefaultPresetId：群聊默认的聊天预设 id（2026-12-30；不写 = 跟私聊默认，明确选过就写、包括 \'default\'；指向的那套不在了读入时丢掉）',
        kind: 'setting', backup: 'yes', restore: 'ask', fresh: 'same', export: null,
        how: '备份里是顶层 phone.rules / phone.defaultPresetId / phone.groupDefaultPresetId（默认 / 没设过时不写）。空浏览器：直接用备份的。已有数据：和本机的不同（开关逐个比；两个默认各比两边那套的内容，phone-backup.js chatSettingsChanged）才算一样可以应用的设置，'
            + '并进「是否应用备份中的……」那句问话（问话里叫「手机聊天规则和默认聊天预设」），答「是」开关整份换成备份的、两个默认各指到换算后的那一套（备份里没写群聊默认 = 本机的不动）；和壁纸 / 个人资料跟着同一个回答。不在 global 里，所以不在 backup.js SETTING_KEYS 里。'
            + '旧数据 / 旧备份（开关在 \'default\' 预设上）：本机的读入时搬过来（记录上还没有 rules 时，phone-data.js legacyRulesFrom），旧备份恢复时同样读出来当备份里的开关。'
            + '会发给模型：开着的规则对应的固定文字进第一条 system（关掉 = 不拼、对应的隐藏标记也不执行）；前端卡和脚本读不到',
    },
    phoneSelection: {
        key: 'phone', what: 'PhoneRecord 里的【当前选择】：modelRef（手机聊天用的「接口 + 模型」，没有 = 跟 RP 的 chatModel）、lastPresetId（上次新建会话时选的聊天预设）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '导出时 phone 字段里不带（phoneForBackup 不写）；恢复时不从备份的 phone 拿、本机的不动；空浏览器 = 没有（跟着 RP 的模型、默认预设）。只有这两样的 phone 记录不算「有数据」（hasPhoneData）。'
            + 'modelRef 空着时从备份补（2026-12-03，backup-selection.js）：网页版、本机另选了手机模型、带了接口列表时，备份顶层 selection.phone 记「接口地址 + 模型名」（不记 id、不含 key）；'
            + '恢复时只有备份里手机那处确实有记录、且本机没有 modelRef（或指向不存在的接口）才按地址补上；本机另选了有效的不动。lastPresetId 不补',
    },
    phoneBookComments: {
        key: 'phone', what: '读书评论的三个设置（2026-12-29，types.js「补记：读书评论」）：PhoneRecord.bookModelRef（书评模型 {endpoint, model}，没有 = 跟手机模型）、'
            + 'bookBatch（每批发多少字原文 5000–200000，默认 50000 不写）、bookPresetId（2026-12-30：选中哪套书评预设，不写 = \'default\'；指着的那套不在了读入时丢掉）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '书评模型和 modelRef 同类（指向本机的接口 id，换了浏览器就对不上）；每批字数和 bookCtxLen 同类（决定一次请求花多少钱的行为开关）。存本机、导出时不带（phoneForBackup 不挑它们）、恢复时本机的不动、空浏览器 = 默认。'
            + '书评模型不像 modelRef 那样从备份的 selection 里补：没有它就跟手机模型，不会什么都用不了',
    },
    phoneBookPresets: {
        key: 'phone', what: 'PhoneRecord.bookPresets：书评预设库（2026-12-30，types.js「书评预设库」）BookPreset[]：{id, name, preset: 酒馆预设本体（形状同 RP 的 PresetRecord）, createdAt, updatedAt}；含改过的「默认书评预设」（id \'default\'，没改过就不在数组里）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same',
        export: '一次导出一套，酒馆预设原格式的 JSON（ui/tab-preset.js 的「导出」，再过一遍 sanitizePreset）；导入只认酒馆预设（reading-presets.js），同名且内容相同不再加一份、不同自动加后缀',
        how: '用户写的 / 导入的文字，算内容。没有就不写这个字段。进备份的 phone.bookPresets（一键备份也带）；恢复取并集，规矩和聊天预设库是同一份代码（phone-backup.js mergePresets）。'
            + '读入（phone-data.js normalizeBookPreset）过 cleanPresetBody：酒馆预设里的反代地址 / 密码、附加请求头进不了存储，也就不会随备份、镜像、单独导出带走。会发给模型：写段评 / 总书评的请求里带启用的文字条目和采样参数；前端卡和脚本读不到',
    },
    sessionBookNotes: {
        key: 'phonechat:<sessionId>', what: 'PhoneSession.bookNotes：这个私聊带哪几本书的书评（书 id 的数组，最多 20；2026-12-29，默认不写，群上不写）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '会话的一部分，跟着 phonechat 走：进备份 / 镜像，判重签名不看它（重复的会话本机的不动）。书恢复时换新 id，所以带书的备份并完书之后，把这次新加的会话上的书 id 按对照表换算（phone-store.js remapSessionBooks）；'
            + '对不上书架的 id 留着、发请求时忽略。发给模型的不是它本身，是勾着的书里这个角色自己写的总书评和全部段评、用户在划线上写的备注（只在用户亲手发的请求里，放在最后一条 system）',
    },
    phoneAuto: {
        key: 'phone', what: 'PhoneRecord.auto：主动消息的总开关和每天的判断次数 {off?: true, daily?: 0–10（最多问几次）, dailyMin?: 0…daily（今天「发了」不到它时用不带 [不发] 的强制版说明；2026-12-03）}（2026-11-29；默认开、最多 5 最少 2，默认值不写；只存过 daily 的旧数据保留它、最少 = min(2, daily)；Me →「聊天设置」→「自动消息」）；'
            + '朋友圈的两样 moments?: 0（自动刷朋友圈关；2026-12-03 起是开关，开 = 每个好友每天最多一轮，不写；以前存的 1–10 当开）、react?: false（用户发帖 / 评论后不让好友回应；默认开）、keep?: 朋友圈最多保留几条帖子 20–2000（默认 200；改小后下次写朋友圈时才裁），和主动消息的总开关互不相干',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '是行为开关（CLAUDE.md：当前选择包括行为开关）：存本机，导出时不带（phoneForBackup 只挑预设 / 表情 / 壁纸 / 资料 / 会话），恢复时本机的不动（planPhoneImport 以本机记录为底子）；'
            + '空浏览器 = 默认（开、每天最少 2 最多 5 次）。总开关关着 = 主动消息和约定都不触发、平时的请求里不拼约定规则；2026-12-08 起 off 是「自动消息」的总开关，下面三个勾选 proactive?: false（主动消息）、calendar?: false（日历到点）、moments?: 0（刷朋友圈）各管一种，新的两个和 off 同类（当前选择、不进备份、恢复不动、默认开不写）；它们只管这三种，不管头像描述、群成员变动后的接话、用户发帖后的回应。规则见 types.js「主动消息、约定」。'
            + '唯一的例外（2026-11-30）：恢复后朋友圈帖子总数超过 keep 时，恢复在同一次写里把 keep 调高到刚好容得下（≤ 2000，只调高；phone-backup.js planPhoneImport，摘要里说一句）——'
            + '不调高的话下一次任何朋友圈写入就按 keep 裁掉最旧的帖子，可能是本机原有的（违反「内容取并集、本机的不删」）',
    },
    phoneMemorySettings: {
        key: 'phone', what: 'PhoneRecord.memory：手机聊天记忆的设置 {on?: true（默认关）, every?: 每攒多少条新消息整理一次 20–300（默认 100）, pick?: 每次最多记几条 1–20（默认 3）, max?: 每个会话最多保留几条 0–1000（默认 100；0 = 不限）, merge?: false（满了合并最早的，默认开、只在关掉时写）, mergeTake?: 满了一次合并最早的几条 10–500 且比 max 小（默认 50）, since?: 打开开关的那一刻（只在开着时写）}（2026-12-20，types.js「补记：手机聊天记忆」和末尾「补记：手机聊天记忆满了合并」「补记：记忆合并条数可设」；默认值不写，全默认 = 没有这个键）；'
            + 'PhoneRecord.bookCtxLen：Reading 分享划线时附带前文的字数 0–200000（默认 10000 不写，0 = 不带；同一页、同一类）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '和同一页的「自动消息」那组同类：会花额度的行为开关，存本机、导出时不带（phoneForBackup 不挑它）、恢复时本机的不动（planPhoneImport 以本机记录为底子）、空浏览器 = 关。'
            + '读到时 phone-memory.js normalizeMemorySettings 清一遍（超范围夹回、坏值当默认）。不发给模型；开着时决定要不要发整理请求、聊天请求里带不带「你记得的事」',
    },
    phoneMemory: {
        key: 'phonechat:<sessionId>', what: '手机聊天记忆的条目（2026-12-20，types.js「补记：手机聊天记忆」）：会话上的 mem {items: [{id, at, text, by?: \'me\'}], upto?: 整理到哪条消息, uptoAt?}（没有条目也没整理过 = 不写）；'
            + '以及用户消息上的 bookCtx {title, before}（Reading「发给…」时带的书里前文，快照）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '就是会话的一部分，跟着 phonechat 那一行走：进备份 / 镜像，恢复时并集、判重签名不看它（重复的会话本机的 mem 不动），新加的会话原样带进来（消息 id 不变，upto 照用）。'
            + '读入时 phone-memory.js normalizeSessionMemory / phone-bookctx.js normalizeBookCtx 清洗：坏形状丢掉、消息和会话留着。清空聊天记录时记忆一起清（整个 mem 去掉），删会话跟着没；打开开关时已有会话会被写上 upto（= 现在的末尾）。'
            + '会发给模型：开关开着时条目作为「你记得的事：」进这个会话每次请求的最后一条 system；bookCtx 作为那条消息前面的一段进历史（记忆整理的转写不带它）。前端卡和脚本读不到',
    },
    phoneAvatarState: {
        key: 'phone', what: 'PhoneRecord.profile 上头像的两个状态字段（2026-11-29，types.js「头像」）：avatarAt（换头像的时间，每个好友的下一次请求据此带一句「对方刚换了头像」）、avatarAsked（这张头像已经问过模型写描述了 = 头像 id，先落盘再花钱）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '这台设备的状态：导出时去掉（phone-backup.js profileForBackup），恢复个人资料时随整份资料换掉（= 没有：不提醒、也不会补问）；只在有头像时认，清除头像一起没了。不发给模型（avatarAt 只决定要不要带那句提醒）',
    },
    phoneAutoUsage: {
        key: 'phone', what: 'PhoneRecord.autoUsage：今天已经做了几次主动消息判断、真的发了几次、问过谁 {day: 本地日期, used, sent?（> 0 才写：主动消息写入了气泡、刷朋友圈那一轮发了帖，各 +1，写入之后记；2026-12-03）, who?: 会话 id[]}（2026-11-29；旧版本的 appts「约定每天的次数」2026-11-30 随约定一起废了，读到就丢）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '当前状态，不是内容也不是设置：不进备份、恢复时不动、空浏览器 = 今天还没问过。只在真要发一次主动消息判断【之前】写（先落盘再花钱）；翻日后第一次要发时整个换成新的一天。'
            + '没用过 = 不写。上一次检查的时间只在内存里，不落盘',
    },
    phonechat: {
        key: 'phonechat:<sessionId>', what: '一个手机会话（PhoneSession）：引用的卡 cards（数组，单聊一张；一张卡只有一个会话，恢复时容忍多个）、好友验证消息 intro（每次发送都进提示）、聊天预设 presetId（2026-12-05：这个会话单独选的那套；不写 = 跟全局默认；\'default\' 也是明确的选择；指向的那套不在了 = 当作没写、读入时不清）、'
            + '消息（一个气泡一条，带时间、同一次生成的 gen、表情 id、主动发来的标 auto: true；转账气泡上可选的 received = 转账已领取的时间（毫秒），随会话进备份）、收藏 favorites（整条收藏，只记位置）、已读到哪 readAt、标题、置顶、'
            + '这个好友的主动消息开关 autoMsg（只在关掉时写 false）、私聊的「群聊记忆」开关 groupMem（只在关掉时写 false、群上不写，随会话进备份）、日历的「已处理到」handledUntil（2026-11-30，当前状态，见 phoneCalHandled 那一行）、'
            + '亲属卡 kinCard（2026-12-09，types.js F2：这个角色把亲属卡绑给了用户 = 绑定时间，只在私聊上、默认不写，随会话进备份）及消息上的 payBy（用了谁的亲属卡，卡 id）/ kinpay（扣款通知行），都是内容，跟着会话走；消息上的 quote（2026-12-15，引用消息：{id, role, from?, text} 快照，不联动、不存名字，读入时 phone-quote.js normalizeQuote 清洗，形状不对丢掉 quote、消息留着）同样是内容，随消息进备份 / 镜像；'
            + '用户消息上的 forward（2026-12-15，转发聊天记录，types.js「补记：转发聊天记录」：{from, items: [{role, name, text}]} 快照，那条消息 content 为空串；只有名字和文字、没有卡 id，恢复时不用换算；'
            + '读入时 phone-forward.js normalizeForward 清洗，形状不对丢掉 forward、消息留着）同样是内容，随消息进备份 / 镜像；'
            + '关联的 RP 存档 rpChat（2026-12-09，types.js F3：这张卡的一个存档 id，只在私聊上、默认不写；恢复时按 planBackupImport 的 maps.chats 换算成导入后的存档 id（映射不到就去掉），指向的存档不在了发请求时当作没关联并清掉；'
            + '关联后那个存档已有的记忆摘要会进这个会话每次请求的最后一条 system）、拍一拍（types.js F4：消息上的 pat = {from, to, suffix?}，卡 id 恢复时换算；会话上的 patSuffix = 角色自己的后缀），都是内容，跟着会话走；'
            + '旧版本的 appointments（2026-11-29 偷偷存的约定）读到时留着，第一次读日历时迁进 phonecal、从会话上去掉（新代码不再写它）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '恢复时并集：判重只比「换算后的卡 + 每条消息的角色 / 原文 / 时间 / 说话人」，不看 id、标题、intro、预设的选择、readAt、置顶、收藏、消息 id、表情 id。'
            + '重复的不新增，备份里的收藏并进本机那个（mergeHighlights），别的一律不动。新加的换新 id，引用换算：卡（planBackupImport 的 maps.cards；映射不到的原样留着 = 「角色卡已删除」的会话，只能看）、'
            + '预设（按预设并集的换算对到本机那一套；映射不到 = 不写，跟全局默认）、旧的 personaId（2026-11-29 作废）读到就丢、表情（映射不到的留着，显示时退回按名字找 / 显示成文字）；恢复进来的都算已读。'
            + '世界书不存在会话里：每次生成时按这张卡在 RP 里现在生效的现算（books.js entriesForCard，用户定的「和 RP 是通的」）；旧数据里的 worlds 字段读到就丢掉。'
            + '删卡时不删会话（会话留着、只能看，按「卡在不在」现算，不落盘）。会发给模型：最近的消息（ChatPreset.history 条、受上下文上限约束）、intro。收藏不发；前端卡和脚本读不到。'
            + '图片气泡（2026-11-29，messages[].image = 图片 id，content 固定「[图片]」）：恢复时每个图片气泡各给一个新图片 id（备份里没带图的指向不存在的新 id = 显示「图片不在这台设备上」）；'
            + '图只在「新发的、模型还没回过」那一次请求里作为图片内容发给这次手机聊天选的接口（能看图的才发），之后只发「[图片]」。'
            + '角色搜图的气泡（2026-11-29，assistant 消息上的 webimg = {q, thumb?, full?, page?, title?}：关键词和维基共享资源的地址，不是本机存储的图；content 是「[图片:关键词]」）：跟着会话进备份，判重签名不看它；'
            + '读入时地址必须是 upload / thumb.wikimedia.org、必应缩略图域名（th.bing.com / *.mm.bing.net）开头的，文件页必须是 commons.wikimedia.org 开头的，否则丢掉（缩略图丢了 = 显示成「图片加载失败」的占位）；历史里发给模型的就是 content 那一行原文。'
            + '主动消息（2026-11-29）：autoMsg、消息上的 auto 都跟着会话进备份，判重签名不看它们；handledUntil 和旧的 appointments 不进备份（旧约定转成日历事项进 phone.calendar；'
            + '恢复旧备份时会话上的约定转成日历事项、从会话上去掉）。日历见 phonecal 那一行、types.js「Calendar」。'
            + '头像（2026-11-29，types.js「头像」）：chatAvatar {img, desc?}（角色经回复里的标记换的聊天头像，图另存一份在 phoneimg:，只影响手机 Chat 的显示；desc 作为「关于角色」里的一行发给模型）、'
            + 'avatarSeen（「对方刚换了头像」已经告知到哪一次）：都跟着会话进备份，判重签名不看；头像的图进 phone.photos（同一个勾），恢复时换新 id、备份里没带图就去掉聊天头像；已经存在的会话恢复时不动它的头像。'
            + '换头像 / 换回 / 删好友时旧头像图同一个事务删掉（phone-photo.js photoIdsOf 把它算作这个会话引用的图）。'
            + '按会话的聊天背景（2026-12-15，types.js「补记：按会话的聊天背景」）：chatBg {img}，待遇和 chatAvatar 完全一样（图另存一份在 phoneimg:，进 phone.photos、同一个勾，恢复时换新 id、备份里没带图就去掉，已存在的会话不动；'
            + '换图 / 恢复默认 / 删好友时旧图同一个事务删掉，清空聊天记录不动；不发给模型）。'
            + '私聊的猜东西小游戏（界面名 Sphinx，2026-12-17，types.js「补记：猜猜看」）：进行中的局 guess {by, answer, img?, at, mid}（结束 / 开始卡片没了就删）、两种卡片消息上的 guess {kind, by, answer?, img?}，'
            + '都是可选字段、默认不写，随会话进备份 / 镜像；图进 phone.photos（同一个勾），恢复时换新 id、没带图就去掉 img。用户出题的局进行中谜底不发给模型，揭晓后答案卡片才带谜底',
    },
    phoneGroup: {
        key: 'phonechat:<sessionId>', what: '群聊（2026-11-30，types.js「群聊」）：会话上的 group {name?: 群名, noDesc?: 不进提示的成员描述（卡 id）, noWi?: 没勾的世界书条目（来源钥匙）, spans?: 成员的在群区间（卡 id → [[加入, 离开|null]]，毫秒）}、'
            + 'cards = 群成员（2–9 个）、消息上的说话人 from（卡 id）；目录条目上的 group: true / gname。私聊会话上的备注名 title（只影响显示，不进提示；群没有备注）。'
            + '群聊匿名（2026-12-17，types.js「补记：群聊匿名」）：开着时 group.anon {at, map: {\'me\' | 卡 id: 代号}}（结束就删）；消息上的 anon（发的时候的代号）、拍一拍通知上的 anonNames、开启 / 结束那两条 system 行上的 anonEvent / anonReveal，都是可选字段、默认不写，随会话进备份 / 镜像',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '群就是一个会话，跟着 phonechat 那一行走：进备份、恢复时并集，判重签名多一个 \'group\' 标记（成员 + 消息，不看群名和勾选）；'
            + '新加的群里成员、说话人、noDesc、spans 的键、noWi 里卡自带条目的钥匙用 maps.cards 换算（映射不到的成员 = 卡不在本机，不进提示）。日历里给群的事项（\'g:<会话 id>\'）按会话 id 的映射换算。'
            + '会发给模型：群的请求里有群名、成员名字、勾了的成员描述、勾了的世界书条目、群消息（「名字：内容」）；成员的私聊请求里带它【在群期间】的群消息（每行「[群聊 群名] 谁：内容」，没起名的群是「[群聊]」「[群聊 2]」）。'
            + '备注名不发给模型。前端卡和脚本读不到。'
            + '匿名：恢复时 anon.map 和 anonNames 的键（卡 id）一样用 maps.cards 换算；开着匿名时群的请求多一条匿名规则（成员真名 → 代号），匿名期间的消息在历史里只标代号',
    },
    phoneimg: {
        key: 'phoneimg:<imageId>', what: '手机里的一张图（PhoneImage：data URL + 宽高）：一个表情、一张壁纸、个人头像，或聊天里用户发的一张图片（2026-11-29）。静态图超尺寸会缩（表情和头像 512、壁纸 2048、聊天图片 1536），动图（GIF、动态 WebP）原样',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: '表情的图跟着表情包文件导出 / 导入',
        how: '不按键原样搬：表情的图内联进备份 phone.stickers[].dataUrl（导出框里「带上表情包和聊天图片」取消勾选时不带，标 stickersOmitted），壁纸的图内联进 phone.wallpaper，头像的图内联进 phone.profile.avatar，'
            + '聊天图片、角色的聊天头像（2026-11-29）进 phone.photos[{id, dataUrl}]（同一个勾，取消时标 photosOmitted）。'
            + '恢复时新图换新 id（所以 fresh = remap；聊天图片不按内容判重，每个气泡各一张）。没被目录 / 壁纸 / 头像 / 图片气泡指着的孤儿图不导出、也不自动删（phone-data.js orphanImageIds 的说明）。'
            + '聊天图片删气泡 / 清空 / 删好友时同一个事务删掉。表情、壁纸、头像的图不发给模型；聊天图片见 phonechat 那一行',
    },
    phoneindex: {
        key: 'phoneindex', what: '手机会话目录（每个会话的卡、预览、条数、未读、收藏数 fav、预设 id），会话列表、「收藏」页和未读角标只读它',
        kind: 'pointer', backup: 'no', restore: 'none', fresh: 'remap', export: null,
        how: '能从会话记录重建（对不上时 phone-store.js 读全部会话重建）；和会话写在同一个事务里；恢复时按「本机的会话 + 新会话」整份重算',
    },
    // ── 朋友圈（2026-11-29；契约 types.js「朋友圈」，纯逻辑 src/phone-moments.js，读写 src/ui/phone/moments-store.js）。一条记录里两类都有，分两行登记（key 相同）──
    phonemoments: {
        key: 'phonemoments', what: '朋友圈的帖子（posts：[{id, by: \'me\' | 卡 id, text, at, images?: 用户帖子的图片 id（图在 phoneimg:）, webimg?: 角色帖子搜的图（只有关键词和地址）, '
            + 'vis?: 用户帖子「对谁可见」的卡 id（没有 = 所有好友）, likes?: [{by, at}], comments?: [{id, by, text, at, re?: 回复的评论 id}]}]）。没用过朋友圈 = 没有这个键',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '进备份的顶层 phone.moments.posts（只有帖子；用户帖子的图进 phone.photos，和聊天图片同一个勾）。恢复时并集：帖子按「作者（换算后）+ 正文 + 时间」判重，'
            + '重复的把备份里多出来的评论（作者 + 文字 + 时间判重）和点赞并进本机那条；新的换新 id，作者 / 可见范围的卡 id 用 planBackupImport 的 maps.cards 换算，图换新 id；'
            + '进来的都算已读；不按上限裁（下一次写朋友圈时才裁到 200 条）。恢复不触发任何请求。删好友（这张卡最后一个会话）时它的帖子、评论、点赞同一个事务删掉；'
            + '删帖 / 超出上限被裁掉的帖子的图同一个事务删掉。会发给模型：每个角色平时的请求里带它【看得见的】帖子 / 评论 / 点赞（每件事一行「[朋友圈] ……」，和聊天气泡按时间排）；'
            + '图不发。前端卡和脚本读不到',
    },
    phoneMomentsState: {
        key: 'phonemoments', what: '朋友圈记录上只在本机的状态：readAt（朋友圈已读到哪）、rounds（今天轮了几次「刷朋友圈」、轮到过谁）、lastRound（每张卡上一次轮到的时间，轮换用）、'
            + 'roundAt（上一轮的时间）、pending（用户发帖 / 评论后还没发的回应请求清单）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '当前状态：不进备份（phone-moments.js momentsForBackup 只带帖子）、恢复时本机的不动（恢复进来的帖子另把 readAt 推到它们之后 = 算已读）、空浏览器 = 没有。'
            + '轮次在发请求【之前】写；pending 和帖子 / 评论同一个事务写，每发一个之前先划掉；页面刷新后剩下的不续发、第一次读进来时丢掉',
    },
    // ── 日历（2026-11-30；契约 types.js「Calendar」，纯逻辑 src/phone-calendar.js，读写 src/ui/phone/calendar-store.js）──
    phonecal: {
        key: 'phonecal', what: '手机 Chat 的日历事项 {v: 1, events: [{id, at（第一次的时间，毫秒）, what（事由，≤ 60 字）, who: \'all\' | 卡 id[], rep?: {unit: hour|day|week|month, n?}, by: \'me\' | \'char\', since}]}：'
            + '用户在 Calendar 页加的、角色在聊天里用 [约定:…] 订的（2026-11-29 的偷偷存的约定改成看得见的）。since = 存下 / 改时间 / 恢复进来的时刻（早于它的各次算已结束，不花钱）。没用过 = 没有这个键',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '进备份的 phone.calendar.events（不带 id、since；会话上还没迁走的旧约定一起转过去）。恢复时并集：判重 = 给谁（卡 id 换算后）+ 时间 + 事由 + 重复规则；本机的不删不改；'
            + '进来的换新 id、since = 恢复那一刻（【恢复进来的数据不触发任何请求】：早于恢复那一刻的各次都算已结束）；在恢复事务里写，读回校验，失败撤销时换回写之前的值。'
            + '删好友（这张卡最后一个会话）时只属于它的事项同一个事务删掉、几个好友的去掉它，「所有好友」的留着；清空聊天记录不动事项。写的时候最多 500 条（先丢最早的已结束的）。'
            + '会发给模型：平时的请求最后那条 system 里带这个好友接下来 7 天内的事（最多 5 条）和已经到点还没提过的；到点时给这个好友发一次请求（规则见 types.js「Calendar」）。前端卡和脚本读不到',
    },
    phoneCalHandled: {
        key: 'phonechat:<sessionId>', what: 'PhoneSession.handledUntil：日历的「已处理到」里由我们写的那一部分（毫秒）。因事项发请求之前推到「现在」（先落盘再花钱）、清空聊天记录时设成现在',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '当前状态：不进备份（phoneForBackup 去掉）；恢复时已有会话的不动，新建的会话 = 恢复那一刻；没写过 = 不写（「已处理到」照样按最后一条消息 / 建会话的时间算）',
    },
    // ── Alter（2027-01-02；契约 types.js「补记：Alter」，纯逻辑 src/alter-*.js，读写 src/ui/phone/alter/alter-store.js）──
    alter: {
        key: 'phone', what: 'PhoneRecord.alter {shown?: true（桌面图标出现过了）, limit?: 素材总字数 1000–30000（默认 8000 不写）, blocks?: 条目（文字条目 {id, name, content, enabled}、占位 {id, marker, enabled}；和出厂一样就不写）}。没出现、没改过 = 没有这个键',
        kind: 'setting', backup: 'yes', restore: 'merge', fresh: 'same', export: null,
        how: '进备份的 phone.alter。恢复不问：本机没改过的那一样才用备份的，改过就留本机的；shown 两边有一边有就有（出现过就不再消失）。'
            + '读入过 alter-data.js normalizeAlter：坏条目丢掉、默认七条缺了补回。发给模型：开着的条目按顺序拼进 Alter 的请求（别的会话不带）。前端卡和脚本读不到',
    },
    alterSession: {
        key: 'phonechat:<sessionId>', what: 'Alter 的会话：cards 是空数组、alter: true 的 PhoneSession（全手机最多用一个），没聊过 = 没有；到了的信是它里面的一条消息，带 letter {sentAt, dueAt, text, images?, stickers?, video?, opened}，消息 id = 信 id',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '跟着 phonechat 那一行进备份 / 镜像。恢复：本机没有就加进来；有就并进那一个（phone-backup.js mergeAlterSession：消息 id 或「角色 + 原文 + 时间」判重，多出来的按时间插进去、算已读，本机的一条不动），不会变成两个。'
            + '信里的图进 phone.photos（同一个勾）、恢复时换新 id，没带图的显示「图片不在这台设备上」。会发给模型：历史照聊天，信写成正文 + [图片] / [表情:名] / [视频] 占位',
    },
    alterletters: {
        key: 'alterletters', what: '还没到的信 {v: 1, letters?: [{id, sentAt, dueAt, text, images?: 图 id, stickers?: [{id, name}], video?: {id, type, bytes}}], done?: 已经送到过的信 id}。没寄过 = 没有这个键。界面上没有任何地方看得到它',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: null,
        how: '进备份的 phone.alterLetters 和镜像（手机/在路上的信.json）；图进 phone.photos、恢复时换新 id。恢复：按信 id 取并集，本机已有的不改；两边任何一边送到过的（done，或会话里已经有这封）不再加，所以不会到第二次。'
            + '清空 Alter 聊天记录、删它的会话都不动它。到期时和 Alter 会话在同一个事务里挪过去（不发请求）。读入过 alter-letter.js normalizeLetters：坏的那封丢掉。没到之前不发给模型；前端卡和脚本读不到',
    },
    altervid: {
        key: 'altervid:<videoId>', what: '一封信里的视频本体（Blob，≤ 50 MB，一封最多一个）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: null,
        how: '待遇同音乐：一键备份不带；完整备份跟着「带上音乐」那个勾进 zip 的 videos/<id>.<扩展名>（不在那份 JSON 里，isBackupKey 不认它）；镜像写「视频/」。'
            + '恢复（ui/media-backup.js importVideos）：普通那份恢复完之后，只收有信指着的、本机没有同 id 的。没带过来 = 信照常到，视频位置由界面说没带过来。'
            + '寄信时和信同一个事务写；到了的信那条消息没了（删掉 / 清空 / 删会话）时同一个事务删。不发给模型',
    },
    // ── 读书（2026-11-29 手机 Reading 应用；契约 types.js「读书」，纯逻辑 src/reading.js，读写 src/ui/phone/reading/reading-store.js）──
    // ── 音乐（2026-11-29，手机 Music 应用；契约 types.js「音乐」）──
    // 2026-11-30 起这两样都【进整体备份，但不在那份 JSON 里】：导出框里各一个勾（默认勾着），勾了备份就是 zip（types.js「整体备份的 zip 形态」）——
    // 那份 JSON（照旧加密）原样放在 zip 里，音乐和书放在旁边的 music/、books/ 文件夹里，不加密。ui/backup.js 的 isBackupKey（JSON 那一份的白名单）里仍然没有这些键，
    // 它们由 ui/media-backup.js 单独读、单独并入（一首 / 一本一个事务，在普通那份恢复成功之后）。
    // 恢复都是并集（内容类）：本机已有的不删不改；判重和合并规则写在 src/media-backup.js（音乐：字节数 + 开头结尾各 1 MB 的 SHA-256；书：书名 + 段的 SHA-256）。
    // fresh = 'remap'：恢复进来的都换新 id。空浏览器判定：有 music:* 或 book:* 的键就不算空（backup.js isEmptyForRestore 的 media）。
    bookindex: {
        key: 'bookindex', what: '读书的书架 {v:1, books: [{id, title, chars, segs, added, readAt, pct, hl, pos?}]}：每本书一条小记录（读到哪 pos、百分比、上次读的时间、划线条数 hl）；旧版本的字号档 font 读入时忽略',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '进整体备份的 zip 形态（books/books.json 清单 + 每本书一个 books/NNNN.json，条目上的书名、加入时间、读到哪跟着书走）。恢复：书名 + 正文指纹一样 = 同一本，不再加一本；'
            + '读到哪：本机这本读过（有 pos）就保留本机的，本机没读过才用备份里的。新书换新 id 加在书架最后（最多 2000 本，满了这一本失败）。'
            + '滚动读书时只重写这一条（所以不放正文、不放划线）。没用过 Reading 的人没有这条键；删光最后一本书时连它一起删。'
            + '读入容错 reading.js normalizeBookIndex：坏数据 = 空书架，坏条目丢掉，id 重复留第一个。「清空所有数据」整库清空，自然包括它。不发给模型；前端卡和脚本读不到',
    },
    book: {
        key: 'book:<bookId>', what: '一本书的正文 {v:1, id, segs: string[], toc: [{t, s}]}（segs = 导入时切好的段，每段几千字；toc = 目录）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '进整体备份的 zip 形态：原样存切好的段和目录（不存原文再重新切——划线和进度的坐标是「第几段 + 段内第几个字」，原样存段往返不会错位）。'
            + '恢复时过 normalizeBookRecord，坏了 / 超过 20 MB 的这一本跳过并说原因。导入时写一次，之后只读不写（最大 20 MB）；删书时和 bookmeta 同一个事务删。不发给模型',
    },
    bookmeta: {
        key: 'bookmeta:<bookId>', what: '一本书的划线 {v:1, id, highlights: Highlight[]}（形状同聊天划线，多一个 q = 划的那段原文；位置 = 段号 + 段内第几个字）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '跟着书进整体备份的 zip（books/NNNN.json 的 highlights）。恢复：同一本书的划线取并集（highlight.js mergeHighlights：位置相同 = 同一条，本机那条不动，只给没备注的补上备注）。'
            + '没有划线时没有这条键。Reading 的摘抄页只读书架里 hl > 0 的书的这一条，用 q 显示原文，不读书的正文；删 / 改备注一个事务改完所有涉及的书。'
            + '读入用 highlight.js normalizeHighlights 清洗（楼 = 段，候选永远是 0）；q 和按位置从书里切出来的文字对不上的划线不画、但不删。'
            + '划线本身不发给模型；带备注的（q 的开头 + 备注）2026-12-29 起会当「用户的评论」发：写段评的请求里带落在那一批原文里的，私聊勾了书评时带最近的',
    },
    bookcmt: {
        key: 'bookcmt:<bookId>', what: '一本书上角色写的评论（2026-12-29，types.js「补记：读书评论」）{v:1, id, cards?: 勾了哪些角色, names?: 卡 id → 名字, prog?: 每个角色写到哪, items?: 段评（位置形状同划线 + card、text）, reviews?: 每个角色一篇总书评, userReview?: 用户自己写的总书评 {text, at}（2027-01-01，「补记：用户的总书评」）}',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '花了额度生成的、用户还能手改，算内容。跟着书进整体备份的 zip（books/NNNN.json 的 comments，没有就不写）；不带书的备份里没有它——离了书的正文，评论的位置没有意义。'
            + '恢复（reading-comments.js mergeComments）：段评取并集（同 id 或「谁写的 + 位置 + 文字」一样 = 同一条，本机的不动），总书评每个角色本机有就留本机的，用户自己那篇同样；'
            + '勾选跟「读到哪」同一条规矩：本机这本有就保留本机的，没有才用备份的；写到哪取两边更靠后的那个（评论并进来了进度却落后，一键全书会把已有的部分再付一遍钱）；恢复不触发任何请求。卡 id 按 maps.cards 换算，映射不到的评论留着（names 显示是谁）、不勾。'
            + '什么都没有时没有这条键；删书时一个事务一起删。会发给模型：写段评、写总书评、勾了书评的私聊（userReview 只有最后这种带）',
    },
    music: {
        key: 'music:<trackId>', what: '一首歌的音频本体（Blob；单曲 ≤ 40 MB；mp3 / m4a / aac / ogg / opus / wav / flac，以浏览器 <audio> 能播为准）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '进整体备份的 zip 形态：music/NNNN.<扩展名>，原样、不加密、不压缩（stored），文件名只是序号（歌名在清单里）。'
            + '恢复：字节数 + 开头结尾各 1 MB 的 SHA-256 一样 = 同一首，不再存一份（备份里它所在的歌单关系照样并进来）；文件头不像音频、超过 40 MB、CRC 对不上的这一首跳过并说原因。'
            + '和索引条目、封面、歌词在【同一个事务】里写（自己添加和恢复并入都是），配额满时整个作废，不会留下半截数据；删歌时同一个事务里一起删。不发给模型、前端卡和脚本读不到',
    },
    musicindex: {
        key: 'musicindex', what: '曲库索引 {version, tracks: [{id, title, artist, album, dur, bytes, type, cover, lyric(0 无 / 1 纯文本 / 2 带时间戳), addedAt}], lists: [{id, name, ids}]}（小，只写它不重写音频）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '进整体备份的 zip 形态：music/music.json 清单（每首的歌名、歌手、专辑、时长、类型、加入时间、文件路径；歌单按名字 + 序号列表，默认歌单标 default: true）。'
            + '恢复：歌单按名字合并（同名的取歌的并集，本机原有的歌和顺序在前，备份里新增的按备份里的顺序接在后面）；备份的默认歌单并进本机的默认歌单；本机没有同名的就新建。'
            + '读入时整理（music.js normalizeMusicIndex：坏条目丢掉、歌单里指向不存在的歌的 id 去掉、重复 id 去掉），坏了也不会让页面打不开。没用过 Music 的人没有这个键',
    },
    musicstate: {
        key: 'musicstate', what: '上次播放到哪：{trackId, listId, pos, mode}（旧版本的 volume 读入时忽略）（播放中每 5 秒、暂停时、页面隐藏时写一次，只读标签页静默不写）',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '是「当前选择」（当前听哪首、播放模式）：永远不进备份（zip 里也没有），恢复时不动，空浏览器 = 什么都不记得。只有真的播放过才会有这个键',
    },
    musicart: {
        key: 'musicart:<trackId>', what: '一首歌的封面（缩到长边 ≤ 512 的 JPEG Blob；歌里没有内嵌封面就没有这个键）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '跟着歌进整体备份的 zip（music/art/NNNN.jpg）；恢复时文件头不像图片的丢掉（歌照样进来，只是没封面）。跟着歌走（同一个事务写入 / 删除）',
    },
    musiclrc: {
        key: 'musiclrc:<trackId>', what: '一首歌的歌词原文（字符串，≤ 20 万字；.lrc 或纯文本；没有歌词就没有这个键）。来源只有用户自己选的 .lrc 文件、粘贴的文本和音频标签里的内嵌歌词，不会从网上找',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'remap', export: null,
        how: '跟着歌进整体备份的 zip（music/lrc/NNNN.lrc，UTF-8，不加密）；跟着歌走。播放时才解析（music.js parseLrc）',
    },
    // ── 备份文件夹（2026-12-02；契约 types.js「备份的去处：固定文件夹、系统分享」，读写 src/ui/backup-dest.js）──
    // 不在 smalltalk/kv 里：单独的小库 'smalltalk-backupdest'（对象仓库 kv，键 'dir'），键名照 'server:config.json' 的写法记成 'idb:<库>/<键>'
    backupDir: {
        key: 'idb:smalltalk-backupdest/dir', what: '「备份文件夹」的目录句柄（FileSystemDirectoryHandle，结构化克隆存进 IndexedDB；只有支持 showDirectoryPicker 的浏览器才会有）。只是一个指向本机文件夹的引用，没有文件内容',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '这台设备的当前选择（往哪个文件夹存）：不进备份、恢复时不动、空浏览器 = 没连（照常下载）。'
            + '不放主库的原因：主库的写入闸门会挡住只读标签页（而只读标签页也能备份、也该能连文件夹），提醒备份的数据指纹又包含主库的全部键名（连一下文件夹不该算数据变了）。'
            + '断开 / 「清空所有数据」时删掉这个键（文件夹里的备份文件不动）。读写权限不存（浏览器自己管，每次写之前查、不够就在那次点击里问）。不发给模型，前端卡和脚本碰不到',
    },
    mirrorState: {
        key: 'idb:smalltalk-backupdest/mirror', what: '镜像文件夹（2026-12-08，types.js「镜像文件夹」）的本机状态：{device: 本机随机标识, on?: 开着, sub?: 设备子文件夹名, lastOkAt?: 上次成功写的时间, lastBundleAt?: 上次每日整包的时间, bundleTooBig?: 上次的整包太大、恢复不了所以没写, dirty?: 上次整包之后有过改动, vaultKeys?: 保险箱模式下带不带加密的 key（没有 = 看有没有 mirrorkeys）, vaultMark?: 上次写进文件夹的是哪一份密文（几个随机 iv，不是秘密）}。镜像的清单在文件夹里（.smalltalk-mirror.json），不在这里',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '这台设备的当前选择 / 状态：不进备份、不进镜像自身、恢复时不动、空浏览器 = 镜像没开。和 backupDir 放在同一个小库（只读标签页也能读；不进提醒备份的数据指纹）。'
            + '断开 / 换文件夹时只留 device（和 vaultKeys）；「清空所有数据」时整条删掉（文件夹里的镜像文件不动）。不发给模型，前端卡和脚本碰不到',
    },
    mirrorKeys: {
        key: 'idb:smalltalk-backupdest/mirrorkeys', what: '镜像里「接口和key（加密）.json」用的加密钥匙（2026-12-11，只有网页版，types.js「镜像文件夹」）：{key: CryptoKey（AES-GCM 256，'
            + 'extractable: false，只能加密）, salt: 推导时的 16 字节盐（base64）, iterations: 600000}。由用户设的密码经 PBKDF2 推导；【不存密码】，钥匙的原始字节页面也读不出来',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'default', export: null,
        how: '这台设备的状态：不进备份、不进镜像（镜像里只有用它加密出的文件，恢复时靠密码 + 文件头里的盐重新推导，用不到这把钥匙）、恢复时不动、空浏览器 = 没设密码。'
            + '设 / 改密码时写；「不再备份 key」「清空所有数据」时删；断开 / 换文件夹时留着（重新连上、开了镜像接着用）。读回来不是不可导出的 AES-GCM 钥匙就当没设（backup-crypto.js backupKeyProblem）。'
            + '不发给模型；沙箱里的前端卡和脚本碰不到这个库。注意：不可导出 ≠ 只能加密——AES-GCM 有 encrypt 权限又能自选 IV 就能还原密钥流，'
            + '所以拿到这条记录的同源代码（本页面、直通模式的卡）能解开用它加密过的所有文件版本（含网盘历史版本）；这些代码本来就读得到当前明文 key，多暴露的只是旧版本里已经删掉的 key。'
            + '它拿不到密码，也解不开完整备份导出的加密文件（盐不同）',
    },
    preDraft: {
        key: 'predraft', what: '手机 Prepreset 里点「暂存」存下的那份草稿（2026-12-30，types.js「补记：Prepreset」）{v: 1, draft: PreDraft}。只有一格，新的覆盖旧的；没暂存过 = 没有这个键',
        kind: 'selection', backup: 'no', restore: 'never', fresh: 'none', export: null, mirror: 'yes',
        how: '编到一半的中间状态：不进整体备份（一键、完整、每日整包都没有），从备份恢复时不动。【进镜像文件夹】（用户定的，唯一一种「不进备份、进镜像」的）：Prepreset/暂存.json；'
            + '从镜像恢复时本机没有暂存才放回来，有就不动（ui/backup.js importBackupFile 的 preDraft）。「保存」成功、「丢弃」、「清空所有数据」时删。'
            + '读入过 src/prepreset.js unpackPreDraft：形状不对 = 当没有，不抛错；写之前去掉酒馆的连接信息。不发给模型，前端卡和脚本读不到。提醒备份的数据指纹不看它',
    },
    ideasCache: {
        // 【已删除（2026-12-22）】Ideas 应用整个删掉了，没有代码再读写这个键。当时存的是公开表 ideas_items 的本机缓存（2026-12-08 起）：
        // {version: 1, fullAt, items: [{id, content, author, tags, likes, createdAt, updatedAt}]}，单独一个键、不在 global 里
        key: 'ideasCache', what: '（已删除）以前手机 Ideas 公开条目的本机缓存 {version: 1, fullAt, items}。Ideas 2026-12-22 删掉了，老用户的存储里可能还留着这个键，没有代码再读写',
        kind: 'legacy', backup: 'no', restore: 'none', fresh: 'none', export: null,
        how: '不进备份、不进镜像（mirror.js mirrorKind 不认）、恢复时不动；留在存储里不主动清，「清空所有数据」整库清空时跟着没。'
            + '提醒备份的数据指纹仍然排除它（ui/backup-remind.js；它不会再变，排除只是为了升级前后指纹一致、不平白提醒一次）',
    },
    cardList: {
        key: 'cardlist:<cardId>', what: '卡目录项（2026-12，types.js「卡头像缩略图」）：{v: 2, id, name, createdAt, usedAt, sig, guide?}（guide = 说明书卡版本，启动找说明书卡只读它），列表（Meetup、导入选卡、手机 Chat）不读整条卡记录就能画',
        kind: 'pointer', backup: 'no', restore: 'none', fresh: 'none', export: null,
        how: '派生数据：store.js 在写 / 删 card:<id> 的同一个事务里顺手写 / 删，永远对得上卡记录；缺了（老用户第一次打开）读卡记录时补写。'
            + '不进备份、不进镜像、不进酒馆导出，恢复备份时随恢复进来的卡记录自动生成；「清空所有数据」时跟着删。不算「数据变了」（备份提醒的指纹不看它）',
    },
    cardThumb: {
        key: 'thumb:<cardId>', what: '卡的列表用小头像（2026-12，types.js「卡头像缩略图」）：{v, sig, url, failed?}，url 是 128px 以内的 webp / png data URL',
        kind: 'pointer', backup: 'no', restore: 'none', fresh: 'none', export: null,
        how: '派生数据：空闲时后台从卡头像生成（ui/card-thumbs.js），sig（头像指纹）和目录项对不上就算过期、列表先画占位（名字首字）并重新生成，所以换头像的所有入口都不用单独处理；'
            + '生成失败记 failed、不再试、列表一直画占位。不进备份 / 镜像 / 酒馆导出；删卡时一起删；「清空所有数据」时跟着删；不算「数据变了」',
    },
    theme: {
        key: 'theme:<id>', what: '用户导入的一套主题（2026-12-17，types.js「补记：主题文件（导出 / 导入）」）：ThemeRecord {v: 1, id: u-…, name, desk?, decoPick?, css, cssOuter?, images: {名字: data URL}, preview?: {light?, dark?}（列表预览图，2026-12-17 补）, importedAt}。'
            + '只有样式和图，没有脚本；没导入过主题的人没有这种键。2026-12-17 第三版起自带的只有默认：Princesse 等四套也是这种记录（u-princesse…），'
            + '来自老用户升级时的一次性迁移（src/ui/theme-migrate.js，标记 localStorage smalltalk.themeMigrated），或「新增样式」窗口里写好 / 选了「查看示例」后「保存」（2026-12-21）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: '样式页每格「⋯」菜单的「导出」（一套 = 一个 .juttu-theme.json）/「新增样式」窗口的「导入文件」（单个 .json 放进代码框、点保存才写；zip 直接导入；同 id 同名时问覆盖还是另存）/「⋯」→「编辑」保存 = 覆盖那一套 /「查看示例」选随包主题后保存',
        how: '进整体备份顶层的 themes（整条记录原样，buildBackup；没有就没有这个字段，备份和以前逐字相同）。恢复（theme-pack.js planThemeImport）：按 id 取并集——本机已有这个 id 的跳过、本机那套不改，'
            + '备份里新的原样加进来（空浏览器同样）；每条先过 normalizeThemeRecord（同导入的清洗：外链 url 去掉、括号要配对、只认已知字段），坏的跳过并计入跳过。'
            + '和别的新记录同一个事务写、读回核对、出错一起撤。进镜像（主题/<主题名>.json，整条记录）。读档容错：坏记录当没有，当前主题指着它就回默认主题。'
            + '用哪套主题仍是 localStorage smalltalk.theme（当前选择，不进备份）。不发给模型；前端卡和脚本读不到（不在 state 里）。「清空所有数据」整库清空时跟着没',
    },
    pet: {
        key: 'pet:<id>', what: '用户导入的一只桌宠（2026-12-21，types.js「补记：桌宠素材包的存储」）：PetRecord {v: 1, id: u-…, name, kind: "grid", size: [宽, 高], palette: {单个字符: #hex | null}, frames: {帧名: string[]}, importedAt}。'
            + '只有格子画（颜色只收 #rgb / #rrggbb / #rrggbbaa），没有脚本、没有图片；只存引擎认识的帧名。没导入过桌宠的人没有这种键；自带的狐狸（pets/fox.json）不在存储里',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: '样式页「桌宠」每只格子右上角菜单的「导出」（一次一只：格子包 = <名字>.juttu-pet.json、图片包 = <名字>.zip；自带的狐狸也能导出）/ 分隔行上的「导入桌宠」（一次只导一只：一个 .juttu-pet.json、一个 zip，或一张 / 几张格子图；一模一样的已经有了就不导；同 id 同名内容不同时问另存还是覆盖，默认另存）',
        how: '进整体备份顶层的 pets（整条记录原样，buildBackup；没有就没有这个字段，备份和以前逐字相同）。恢复（pet-store-format.js planPetImport）：取并集、只比内容（名字 + 尺寸 + 调色板 + 各帧，不比 id / 导入时间）——'
            + '和本机某只一模一样的跳过，内容不同但 id 被本机占了的换个新 id 加进来，本机的不删不改（空浏览器同样）；每条先过 normalizePetRecord（同导入的校验），坏的跳过并计入跳过。'
            + '和别的新记录同一个事务写、读回核对、出错一起撤。进镜像（桌宠/<名字>.json，整条记录）。酒馆导出不带。读档容错：坏记录当没有（列表不出、选着它的回到「无」）。'
            + '用哪只是 localStorage smalltalk.pet（当前选择，不进备份）。不发给模型；前端卡和脚本读不到。「清空所有数据」整库清空时跟着没。'
            + '2026-12-21 第三步（types.js「补记：桌宠图片包和语录」）：另一种 kind "images"——PetImagesRecord {v: 1, id, name, kind: "images", frames: {帧名: [{src: webp / png 的 data URL, w, h}]}, importedAt}，'
            + '从 zip（散的图片，可带 pet.json；酒馆立绘包同样）或一张格子图（弹框切格子、每格选动作）导入，图缩到长边 ≤ 256px；样式页「添加图片」能往已有的图片包里追加 / 替换帧、删某个动作的帧（同一条记录整条改写）。'
            + '备份 / 镜像 / 判重同上（指纹 = 名字 + 各帧的图）；追加过帧的那只和旧备份里同 id 的内容不同 = 恢复时按「内容不同、id 被占」另存一只新 id。导出 = <名字>.zip（散图 + pet.json）',
    },
    pettalk: {
        key: 'pettalk:<桌宠 id>', what: '一只桌宠的语录和绑定的角色卡（2026-12-21 第三步，types.js「补记：桌宠图片包和语录」）：PetTalk {v: 1, id: "fox" | u-…, card?: 卡 id, lines: [{text, when?}]}。'
            + 'when 是场合（idle 平时不写 / pet / eat / sleep / wake / news / music / water 提醒喝水 / love 表白）；自带狐狸的是 pettalk:fox。语录空了又没绑卡 = 没有这条记录',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: '跟着桌宠的导出走（.juttu-pet.json 的 lines 字段 / 图片包 zip 里 pet.json 的 lines；导入时带进来）。绑定的卡不导出',
        how: '进整体备份顶层的 petTalk（buildBackup；没有就没有这个字段）。恢复：按桌宠 id 对照表找本机那只（狐狸 = fox；导入的按 planPetImport 的 idMap：新加的 = 新 id、判重的 = 本机那只），'
            + '和本机的取并集（pet-talk.js mergePetTalk：本机的句子在前、备份里逐字不同的接后面，到 200 句为止；本机没绑卡才用备份的绑定，卡 id 按恢复的卡 id 对照表换），在恢复的同一个事务里现读现写、读回核对、出错一起撤。'
            + '进镜像（桌宠/语录/<桌宠 id>.json）。删桌宠时一起删。写台词的请求只在用户点了才发（导入后选卡 / 「让 TA 再写十句」），用手机的模型；材料只有卡的名字、描述、性格和用户手机资料里的称呼；「再写十句」时另附这只桌宠已有的最多 60 句台词（让模型别重复）。'
            + '不发给别的请求；前端卡和脚本读不到；Feedback 不传。「清空所有数据」整库清空时跟着没',
    },
    petfood: {
        key: 'petfood', what: '桌宠菜单里「吃什么」的候选菜（2026-12-21 第四步，types.js 桌宠第四步那一节；pet-food.js）：{v: 1, items: string[]}，全局一份、不分哪只桌宠。'
            + '用户没改过 = 没有这条记录（用自带的 PET_FOOD_DEFAULT，默认值不落盘）；改完正好等于默认 / 点「恢复默认」= 删掉；items 可以是空数组（全删了，菜单里那一项灰着）',
        kind: 'content', backup: 'yes', restore: 'merge', fresh: 'same', export: null,
        how: '进整体备份顶层的 petFood（字符串数组；没有记录就没有这个字段）。恢复：在恢复的同一个事务里现读本机的（没有 = 默认那一份）、取并集（pet-food.js mergePetFood：本机的在前，备份里逐字不同的接后面，到 100 道为止；'
            + '不删本机的、不问），读回核对、出错一起撤。坏数据读入当没改过（用默认）。进镜像（桌宠/吃什么.json）。样式页桌宠一栏里编辑（pet-food-ui.js），过手机写闸。'
            + '不发给模型、掷骰子是纯本地随机；前端卡和脚本读不到；Feedback 不传。「清空所有数据」整库清空时跟着没',
    },
    legacyState: {
        key: 'state', what: '版本 1 的整份旧数据（迁移完成后会删掉）',
        kind: 'legacy', backup: 'no', restore: 'none', fresh: 'none', export: null,
        how: '启动时迁移成新布局（migrate.js migrateV1）；备份只看在不在，不导出',
    },
    legacyBackup: {
        key: 'state.v1.bak*', what: '迁移时有认不出的内容才写的旧数据整份备份，程序永远不自动删',
        kind: 'legacy', backup: 'no', restore: 'none', fresh: 'none', export: null,
        how: '备份里不带（可能很大，而且是旧版本的东西）；导出提示里说一句',
    },
};

/**
 * 不进 IndexedDB 的「这台设备的界面偏好」：存在浏览器的 localStorage 里。
 * 它们不是用户内容，也不是设置：不进整体备份、不进任何导出，恢复备份时不动；换设备 / 清站点数据后回到默认，这是有意的。
 * 读写一律包 try/catch（无痕窗口等用不了 localStorage 时，不记就是了）。上面的 GLOBAL_FIELDS / STORE_KEYS 只登记 IndexedDB 里的东西，
 * 这两个键不在那里，所以单独写在这儿，免得以后有人以为漏登记了；test/data-inventory.test.mjs 核对：源码里出现的 'smalltalk.xxx' 形式的键都登记在这里，这里登记的也都真的在用。
 * @type {Record<string, {what: string, where: string, default: string}>}
 */
export const LOCAL_STORAGE_PREFS = {
    'smalltalk.stealOnBoot': {
        what: '【主要在 sessionStorage；2026-12-03 起 localStorage 里也放一份当退路（20 秒内有效）】一次性标记 {at, why}：点了「更新」或「在这里用」之后，下一次加载页面时拿不到写入锁就 steal（sessionStorage 那份一分钟内有效；启动时读到两份都立刻删掉）。不进备份',
        where: 'src/ui/writer-takeover.js；pwa-ui.js startUpdate 和「在这里用」打标记，archive.js initArchive 读', default: '没有（不 steal）',
    },
    'smalltalk.trustedReload': {
        what: '【sessionStorage】「应用全局美化」拆掉后没收干净、自动刷新页面时的一次性记录 {at, card, chat, draft, greeting, why, landed?}：刷新后据此不停在锁屏、草稿目标再开一次新对话；同一目标 60 秒内不再自动刷新（防打转）。不进备份',
        where: 'src/ui/page-guard.js（读写）；script-host.js scheduleTrustedReload 写，phone.js openPhoneAtBoot、script-host.js landAfterReload 读', default: '没有',
    },
    'smalltalk.panelCollapsed': {
        what: '宽屏下右侧面板是否收起（"1" = 收起；默认不存）',
        where: 'src/ui/drawer.js', default: '展开',
    },
    'smalltalk.theme': {
        what: '界面主题的 id（导入的主题 u-…（2026-12-17，那套不在了就回默认）；默认主题不存这个键。老用户还没迁移时可能是 princesse / mivida / senorita / bubblegum：照旧按包里的样式显示，迁移后改成 u-<id>）',
        where: 'src/ui/theme.js；index.html <head> 里有一小段内联脚本在样式表之前读它，首屏就是对的主题', default: 'default（跟随系统的默认样式）',
    },
    'smalltalk.themeCache': {
        what: '当前主题是导入的（u- 开头）时，它挂到页面上的整段样式的副本：JSON {id, name, desk?, css, lite?}（2026-12-17）。index.html 的内联脚本在画第一帧前读它建 <style>，首屏不闪；'
            + 'name / desk 给启动时临时登记用（桌面在登记信息从存储读出来之前就画了）；整段超过 50 万字时存精简版（lite：图换成透明图）。只是缓存：当前主题换成别的就删，启动后按存储里那套核对、不一样就重写。不进备份、不进镜像',
        where: 'src/ui/theme.js（writeThemeCache / clearThemeCache）；键名 src/themes.js THEME_CACHE_KEY；index.html <head> 的内联脚本读', default: '没有（当前主题不是导入的）',
    },
    'smalltalk.themeHidden': {
        what: '以前样式页「删除」藏起来的自带主题 id 列表（JSON 数组；没藏就不存这个键）。2026-12-17 第三版起界面不再读写（自带的只有默认，删除一律真删）；'
            + '只在老用户一次性迁移时读一次：藏起来的那几套不装成主题文件。键留着不清。不进备份、不进镜像',
        where: 'src/ui/theme-migrate.js 读；清洗在 src/themes.js cleanHiddenThemes', default: '没有',
    },
    'smalltalk.themeMigrated': {
        what: '主题一次性迁移做完了（或判定不用迁）："1"（2026-12-17 第三版）。全新浏览器在 src/ui/theme.js 模块求值时当场记上；老用户等以前的四套自带主题都装成主题文件、'
            + '当前主题也切成 u-<id> 之后才记。记下之后永不再迁（删掉的不会被装回来）。这台设备的记号，不进备份、不进镜像，恢复备份时不动',
        where: 'src/ui/theme.js（全新浏览器）、src/ui/theme-migrate.js（老用户）；键名 src/theme-catalog.js MIGRATED_KEY', default: '没有（老用户：下次启动时迁）',
    },
    // smalltalk.scriptFloatHidden（「脚本」页「隐藏悬浮界面」打了勾的卡 id 列表）：2026-12-17 脚本沙箱 / 悬浮层删了，这个开关一起删了。
    // 老浏览器里可能还留着这个键，没人读、无害，也不主动清。这张表要求「登记的都在用」（test/data-inventory.test.mjs），所以不再登记
    'smalltalk.guideCardPlaced': {
        what: '说明书卡（「帝pseek」）已经自动放过一次："1"（默认不存）。记下之后启动时永不再自动放，所以删了不会自己回来（要回来用 Meetup「导入」→「导入说明书」）。'
            + '启动时已经有带标识的卡也只记这个、不放。这台设备的记号，不进备份，恢复备份时不动',
        where: 'src/ui/guide-card.js GUIDE_PLACED_KEY（initGuideCard 读写，importGuideCard 写）', default: '没有（下次启动时会判断要不要放）',
    },
    'smalltalk.firstRunGuideOff': {
        what: '网页版首次打开的小指引弹窗：点过「不再提示」就是 "1"（默认不存，之后每次打开都会弹，直到装到主屏幕 / 浏览器答应保留数据）',
        where: 'src/ui/first-run-guide.js GUIDE_OFF_KEY', default: '会弹（仅网页版、没装到主屏幕、浏览器还没给持久存储时）',
    },
    'smalltalk.scriptTrusted': {
        what: '「脚本」区「允许直接操作页面」打开了的卡：JSON 数组 [{id: 卡 id, fp: [启用脚本代码的 SHA-256…]}]，最多 200 张（都没开时不存这个键）。'
            + '是这台设备上的安全决定：不进整体备份、不随卡导出；删卡时一起删；脚本代码变了（指纹对不上）自动作废',
        where: 'src/script-trust.js TRUST_KEY；读写在 src/ui/script-host.js（trustedNow / setTrusted / forgetTrust）', default: '都不开（2026-12-17 起没开的卡脚本不运行）',
    },
    'smalltalk.showFloor': {
        what: '聊天区每一楼的楼层号（#12 · 深度 3）显不显示：只在关掉时写 "0"（默认显示，不存这个键）。界面偏好，不进备份，恢复备份时不动',
        where: 'src/ui/tab-misc.js initShowFloor；style.css :root[data-hide-floor] .mes_idx', default: '显示',
    },
    'smalltalk.splitThink': {
        what: '「杂项」页「把回复开头的思考折叠起来（不再发回给模型）」：只在关掉时写 "0"（默认开，不存这个键）。开着时 RP 聊天区把回复开头的 <think>…</think> 画成收起的折叠块、'
            + '发给模型的历史和外置记忆的摘要输入里去掉它（聊天记录原文不改）；关掉 = 全按原文。行为开关，不进备份，恢复备份时不动；手机聊天不受它管',
        where: 'src/reasoning.js SPLIT_THINK_KEY / splitThinkOn；勾选框在 src/ui/tab-misc.js initSplitThink', default: '开',
    },
    'smalltalk.thinkTags': {
        what: '「杂项」页「还要当成思考的标签」：用户追加的标签名（规范化后的逗号分隔字符串，如 "blend,思考"；空 = 不存键）。'
            + '追加的名字和 <think> / <thinking> 同等对待（开头折叠、不发回模型）；手机聊天也认。行为偏好，不进备份，恢复备份时不动',
        where: 'src/reasoning.js THINK_TAGS_KEY / thinkTags / normalizeThinkTags；输入框在 src/ui/tab-misc.js initSplitThink', default: '空（只认内置两组）',
    },
    'smalltalk.haptics': {
        what: '「杂项」页「震动反馈」（2026-12-15）：只在关掉时写 "0"（默认开，不存这个键；再打开就删键）。开着时发送键、桌面长按拎起图标、下拉刷新拉到位、拍一拍会 navigator.vibrate 一下。'
            + '浏览器没有这个接口（电脑、iPhone）时设置里不出现这一行。设备偏好，不进备份，恢复备份时不动；不发给模型、脚本读不到、镜像不写',
        where: 'src/ui/haptics.js HAPTICS_KEY；勾选框在 src/ui/tab-misc.js initHapticsBox', default: '开',
    },
    'smalltalk.pet': {
        what: '现在用哪只桌宠（2026-12-21 第二步起改义，原来是开关）：没有这个键 = 不用（样式页「无」）；"fox" = 自带的像素狐狸；"u-…" = 导入的那只（IndexedDB pet:<id>，STORE_KEYS.pet）。'
            + '旧值 "1"（第一版的开关开着）当成 "fox"；认不出的值当「无」；选的那只已经不在了（被删、记录坏了）读的时候清掉这个键。'
            + '选了才取素材、建元素，碰一碰有反应，全部本地动画、不发请求。当前选择：不进备份，恢复备份时不动；不发给模型、脚本读不到、镜像不写',
        where: 'src/ui/phone/pet/pet-prefs.js PET_KEY（currentPetId / choosePet / currentPetPack）；样式页格子在 src/ui/phone/pet/pet-settings.js（data-fk pet-pick:none / pet-pick:fox / pet-pick:<id>）', default: '没有（无）',
    },
    'smalltalk.petRp': {
        what: '「桌宠」一栏的「在 RP 页也显示」（2026-12-21）：勾上是 "1"（默认不勾，不存这个键）。勾上后手机收起时桌宠在整个页面里活动；没勾时只在手机里出现。设备偏好，不进备份',
        where: 'src/ui/phone/pet/pet-prefs.js PET_RP_KEY；勾选框在 src/ui/phone/pet/pet-settings.js（data-fk pet-rp）', default: '不勾',
    },
    'smalltalk.petPos': {
        what: '桌宠被拎起来挪过之后的位置：JSON {x, y}，都是 0–1 的比例（相对活动范围：手机里 = 手机壳的矩形，RP 页 = 视口），所以换窗口大小 / 手机尺寸后仍在范围里。'
            + '拖过一次才写；坏数据 = 默认位置。设备偏好，不进备份',
        where: 'src/ui/phone/pet/pet.js（readPos / savePos）；键名 src/ui/phone/pet/pet-prefs.js PET_POS_KEY', default: '没有（右下偏上）',
    },
    'smalltalk.petScale': {
        what: '每只桌宠的大小（2026-12-22）：JSON {桌宠id: 倍数}，倍数 0.5–2、步长 0.1；100% 的不写，全是默认时删掉这个键；坏数据当没设。'
            + '「编辑桌宠」弹框的「大小」滑杆写它，删桌宠时去掉那一项。设备偏好，不进备份、镜像不写',
        where: 'src/ui/phone/pet/pet-prefs.js PET_SCALE_KEY（petScaleOf / setPetScale / dropPetScale）；滑杆在 src/ui/phone/pet/pet-settings.js（data-fk pet-scale）', default: '没有（都是 100%）',
    },
    'smalltalk.perfHud': {
        what: '「杂项」页「显示性能数字」（2026-12-11，诊断用）：开着是 "1"（默认不存）。开着时屏幕角上常驻一小块数字（楼层数、前端卡 iframe 已长好 / 总数、JS 堆、最近 10 秒最长的长任务）。'
            + '设备偏好，不进备份，恢复备份时不动',
        where: 'src/ui/perf-hud.js PERF_HUD_KEY；勾选框在 src/ui/tab-misc.js initPerfHudBox', default: '关（不建节点、不挂观察器）',
    },
    'smalltalk.perfHudLast': {
        what: '「显示性能数字」开着时，页面隐藏 / 卸载那一刻的最后一组数字：JSON {at, floors, frames, sized, pending?, heapMB?, longMs?}，下次打开时显示成「上次离开时：…」（判断上次是不是崩了）。'
            + '开关关掉时一起删；坏数据 = 不显示那一行。不进备份',
        where: 'src/ui/perf-hud.js PERF_HUD_LAST_KEY', default: '没有',
    },
    'smalltalk.eagerFrames': {
        what: '前端卡 iframe 晚建的逃生开关（2026-12-11 性能修复第二批）："1" = 恢复以前的「画楼层时所有前端卡 iframe 立刻全部建好」。'
            + '默认不存（= 只建最后一楼、眼前和上下各约一屏多的，滚到附近才建、建了不回收）。万一某张卡依赖旧行为时用；界面上没有入口。行为开关，不进备份，恢复备份时不动',
        where: 'src/render.js EAGER_FRAMES_KEY / eagerFramesOn', default: '晚建',
    },
    'smalltalk.eagerFloors': {
        what: 'RP 聊天页楼层内容晚补的逃生开关（2027-01-01 性能修复）："1" = 恢复以前的「进存档时把所有楼的内容一口气画完」。'
            + '默认不存（= 超过 40 楼的存档先画最后一屏，其余滚到附近或空闲时补）。某张美化卡的旧楼样子不对时可以开。界面上没有入口。行为开关，不进备份，恢复备份时不动',
        where: 'src/ui/chat.js EAGER_FLOORS_KEY / eagerFloorsOn', default: '晚补',
    },
    'smalltalk.frameLibsAll': {
        what: '前端卡 iframe 的库按需加载的逃生开关（2026-12-12 性能修复）："1" = 恢复以前的「每个前端卡都带 Font Awesome、jQuery、Tailwind、Vue」。'
            + '默认不存（= 看卡代码用到哪个才带哪个，规则在 frame-libs.js LIB_RULES）。卡动态拼类名 / 动态用库、规则没认出来时用；界面上没有入口。行为开关，不进备份，恢复备份时不动',
        where: 'src/frame-libs.js FRAME_LIBS_ALL_KEY / frameLibsAllOn', default: '按需',
    },
    'smalltalk.noBubblePace': {
        what: '手机聊天里回复气泡「逐条冒出来」的开关："1" = 不排队、一批直接全出（默认不存；浏览器测试里默认设上）。界面偏好，不进备份',
        where: 'src/ui/phone/chat/chat-room.js paceOff', default: '逐条冒出来',
    },
    'smalltalk.vaultTodo': {
        what: '【在 sessionStorage 里】保险箱（2026-12-11 第 ② 阶段，types.js「保险箱」）的一次性待办：\'setup\'（给 key 设密码）| \'change\'（改密码）| \'disable\'（不再加密）。'
            + '「接口」页点了对应按钮就记下并重新加载，启动锁屏上读一次就删，在那里（保险箱封存之前）由保险箱完成。不进备份。（第 ① 阶段的试验开关 smalltalk.vault 已删除）',
        where: 'src/ui/vault-boot.js VAULT_TODO_KEY / requestVaultTodo', default: '没有',
    },
    'smalltalk.deskLayout': {
        what: '手机桌面图标的摆放，按列数分别记：JSON { "<列数>": { 应用 id: [行, 列] } }（列数按屏幕算，至少 4）。从没拖过不存这个键。'
            + '读入一律过 src/phone-desk.js parseStore / layoutFor：第一版的旧格式 { 应用 id: 格子序号 } 按 4 列转换；坏数据回默认，越界 / 重叠 / 缺的应用放进第一个空格，多出来的 id 丢掉；只读标签页里也能改',
        where: 'src/ui/phone/desk.js DESK_KEY（界面上没有复位入口）', default: '按应用清单顺序从左上起排',
    },
    'smalltalk.backupPrefs': {
        what: '一键备份用的「上次完整备份时的选择」（2026-12-02）：JSON {v: 1, keys, encrypt, music, books, stickers}，五个布尔值。'
            + '【绝不记密码】（任何形式都不存；encrypt 只记「上次设了密码」）。读入过 src/backup-remind.js parsePrefs：坏了 = 没有记录，只认这五个字段',
        where: 'src/backup-remind.js PREFS_KEY；读写在 src/ui/backup-remind.js loadPrefs / savePrefs（完整备份成功后记；第一次一键备份成功后记下默认）', default: '没有记录：一键备份按「不带 key、不带音乐和书、带表情图片、不加密」',
    },
    // smalltalk.ideasLiked（点过赞的 id）/ smalltalk.ideasAuthor（上次填的作者名）：2026-12-22 随 Ideas 应用一起删了，
    // 源码里不再出现，所以不再登记（测试要求登记的键都真的在用）；老用户的 localStorage 里可能还留着，没人读，也不进备份
    'smalltalk.feedbackToken': {
        what: '手机 Feedback（意见箱，2026-12-09）的匿名暗号：32 位十六进制随机串（bytes.js randomToken），第一次打开 Feedback 时生成。它就是「你是谁」——服务端只存它的 sha256 当会话 id；'
            + '清了浏览器数据 / 换浏览器 = 换了个人，以前的对话看不到了（这是有意的：不登录、不收集任何个人信息）。不进备份、不进任何导出，恢复备份时不动',
        where: 'src/ui/phone/feedback/feedback-store.js（loadToken / ensureToken；读入过 src/feedback.js validToken，坏了 = 没有）', default: '没有（从没打开过 Feedback；这时页面启动不发任何 Feedback 请求）',
    },
    'smalltalk.feedbackAdmin': {
        what: '手机 Feedback 的管理口令：连点标题 5 次、输对（服务端核对过）后才存；「退出管理」或服务端说口令不对时删掉。只在站长自己的设备上，源码里没有它。'
            + '有它 = 这台设备打开 Feedback 是管理视图。当前选择，不进备份、不进任何导出，恢复备份时不动',
        where: 'src/ui/phone/feedback/feedback-store.js（loadAdmin / saveAdmin / clearAdmin）', default: '没有（访客视图）',
    },
    'smalltalk.feedbackSeen': {
        what: '手机 Feedback 的「看到哪了」：上次在 Feedback 里看到的最新一条（访客 = 站长发来的回复 / 公告；管理员 = 访客发来的消息）的时间（毫秒），比它新的才在桌面图标上亮红点。只往前推。不进备份',
        where: 'src/ui/phone/feedback/feedback-store.js（loadSeen / saveSeen），判断在 src/feedback.js visitorUnread / adminUnread', default: '0（有任何站长的回复 / 公告就算未读）',
    },
    'smalltalk.backupState': {
        what: '提醒备份用（2026-12-02）：JSON {v: 1, at?, sig?, firstAt?, snoozeUntil?}——上次成功备份的时间、当时的数据指纹（不是数据本身，只是一串摘要）、'
            + '从没备份过时第一次看到有内容的时间、「过几天再说」的期限（毫秒时间戳）。读入过 src/backup-remind.js parseState：坏了 = 当作从没备份过',
        where: 'src/backup-remind.js STATE_KEY；读写在 src/ui/backup-remind.js（noteBackupDone / 启动时的判断 / 「过几天再说」）', default: '没有记录：从第一次看到有卡或存档那天起算 7 天',
    },
};
