# Market Lingo 多语种商品文案校对
该工具协助外贸运营人员校对中文商品介绍及英文、西班牙文译文。输入本地商品目录、术语表和成对文案，输出可追溯的句段对应、术语和数量差异及审核记录。它不翻译文本，不连接在线模型，也不自动确认语义不清楚的内容。
## 使用
环境为 Node.js 22 和 TypeScript。锁文件包含编译器及 Node 类型定义。依赖准备完毕后，`npm run build` 编译，`npm test` 运行测试，`npm run accept` 运行从错误译文到修订、发布、重启查询的本地验收。所有命令支持离线执行。
`npm start -- help` 查看命令及参数。默认读取 samples 中的 glossary.json、catalog.json，保存状态至 work/state.json。analyze 只分析输入；create 建立初稿；show 显示原文和译文对应关系、问题原文位置与复核状态。revise 创建新版本并重新分析。进入 review 后，accept-warning 可记录低置信对应的人工核对，严重问题必须通过编辑文案解决。publish 需要当前版本号和报告指纹，发布前重新核验商品及术语。
published 可读指定发布版本。compare 比较两版问题。audit 查看操作流水，inventory 按商品查看处理状态，export 输出每条文案最近一次已发布内容，可选择 JSON 或 CSV。若编辑了新稿但尚未发布，导出仍使用原发布版本。

## 多规格变体校对（一行多规格）
运动袜等商品的标题常在一行写出多个具名规格，例如中文“全棉短筒及羊毛中筒成人款”同时包含两款：`cotton-ankle`（全棉 + 短筒）与 `wool-crew`（羊毛 + 中筒），“成人款”是两款共享限定。译文可能跨语种换序（英文先写羊毛中筒）、把共享修饰移位到句首（`Adult wool crew and cotton ankle socks`），或在每个并列项里重复共享说明（`Adult cotton ankle ... and adult wool crew ...`）。整句概念集合无法判断材料、筒长、适用人群各属于哪一款；两个规格的材料交换后所有词仍然存在，旧的词集校对会漏检。

目录在商品条目下用 `variants` 填明归属：
- `sharedConcepts` / `sharedQuantities`：适用于所有规格的属性与数量（如 `audience-adult`）；
- `items[]`：每个具名变体的 `id`、`name`、`concepts`（该规格自有属性，如材料 + 筒长）和 `quantities`（该规格专属数量槽位）。
术语表的概念可用可选 `dimension`（`material` / `shaft` / `audience` / `other`）标注维度；未标注时 `category: "material"` 按材料维度处理。samples 的 `sport-sock-variants` 是完整示例。

变体校对输入（`variant-*.json`）在一次办理中登记同一商品的具名变体并给出三种语言的描述：
```json
{
  "productId": "sport-sock-variants",
  "variants": [{ "id": "cotton-ankle", "name": "全棉短筒成人款" }],
  "texts": { "zh": "……", "en": "……", "es": "……" }
}
```
`variants` 为本次校对登记的具名变体，编号必须与目录一致；`texts.zh` 必填且至少提供 en/es 之一，三种语言齐全时按三语核对。

核心能力在 `src/variants.ts` 的 `VariantEngine`（可复用纯分析模块）：
- 按连词/顿号/逗号（中文 及/和/与/、，英文 and/&/逗号，西语 y/e/逗号）切分并列项，属性词按区间只归属其所在项；目录声明为共享的概念无论出现在句首、句尾还是每项重复，都作用于全部规格；
- 句中唯一的商品词可作为多个并列项的共同主体，报告在 `enumerations[].commonProduct` 保留其覆盖整组的作用范围；省略商品词不阻断，商品身份以 `productId` 目录登记为准；
- 用维度签名枚举“并列项 → 目录变体”的全部最优单射解释（双射，一个目标项不能重复占用同一变体，也不允许两个目标变体匹配同一项）；唯一最优且零成本才判定归属明确；
- 按实际变体逐维度比较三语的材料、筒长、适用人群与专属数量（数量沿用件/双/打等归一换算），输出 `variants[]`（每变体各语言归属、维度一致性、状态）、`bindings`（全部候选解释与首选映射）、`views`（每项证据区间与归属 scope）和 `disputes`（争议语言、原文区间、受影响规格、多种合理解释与摘录）；
- 归属歧义、局部缺词（一项明确不能推定另一项）、材料/人群错配、未登记属性、共享说明缺失、数量不一致均产生 `blocking` 问题，报告 `verified: false`。

办理流程与单文案共用同一 Store：`variant-analyze` 只出报告；`variant-create` / `variant-show` / `variant-revise` / `variant-review` / `variant-accept-warning` / `variant-publish` / `variant-published` 提供登记、版本、复核、发布与回读，审计动作名为 `variant-create` 等，锁、原子替换、摘要校验和审计序号机制完全一致。**`variant-publish` 发布前用当前词表/目录重新分析并要求报告指纹一致且 `verified === true`；任何争议或错配都不能靠人工接受阻断项放行，必须改文案后 `variant-revise` 重新分析。** 不带 `variants` 目录的旧商品仍走原单文案流程；状态文件向后兼容，先前发布的单规格记录可正常 `published` 回读，`inventory` 与 `export` 会合并两类记录（变体发布按语言导出多行）。

样例覆盖四类要求场景：`samples/variant-reorder.json`（跨语种换序 + 共享修饰移位，应 verified）、`samples/variant-shared.json`（共享修饰仅一次/逐项重复）、`samples/variant-swap.json`（同词但材料归属交换，应阻断并给出 en 争议区间与两个受影响规格）、`samples/variant-ambiguous.json`（换序与移位组合，且中文第二项缺少材料归属，应只对 zh 的 `wool-crew` 报争议；修正为“全棉短筒及羊毛中筒成人款”后可发布）；`samples/variant-quantities.json` 演示按变体核对数量。测试见 `tests/variants.test.ts` 与 `tests/variant-workflow.test.ts`。

## 输入与语义约定
文本位置为原始 JavaScript 字符串的 UTF-16 半开区间。词表用精确归一化词形映射概念，支持中文、英文和西班牙文。概念可拥有不同语言的多个表达及互斥关系。匹配优先保留更完整的连续词形，同一句中相同词形指向不同概念时交给人工复核。
商品目录的 requiredConcepts 必须在原文出现，allowedConcepts 限制可出现的内容，quantities 中的值按件、毫米、克、天登记。双按两件、打按十二件，带双的打按二十四件计算。中文整数及按语言选择的阿拉伯数字小数格式均可解析。当前仅处理肯定式、单一明确值及连续文字，遇到歧义文案请人工改写后复核。没有术语或数量锚点的对应关系会被标为低置信。
分析按句段顺序建立单对单、单对双、双对单和缺失侧的对应。术语与数量分别按对应组检查。问题报告列出定位区间和相关概念，不保证自然语言完整翻译准确性。
## 持久化
每次更新需要取得本地状态锁，写入独立临时文件后原子替换状态文件。状态包含当前文案、完整历史、每次发布版本与审计序号，并通过摘要和版本关系校验。当前编辑、复核和发布的版本必须一致；旧版发布可独立回读。状态被占用时等待其他操作结束再重试；进程异常退出遗留锁时，由一名管理员在无并发恢复操作的情况下执行 recover-lock。
样例为合成商品及文案，所有数据仅供本地使用。
