# 夜幕远征遥测 vs2

沿用 vs_balance。先部署兼容 vs1 的 Worker，再发布客户端。回退时先恢复客户端，等旧页面退出后再考虑回退 Worker。旧版 Worker 会拒收 vs2。未改历史数据。

## 取数

```sql
SELECT * FROM vs_balance
WHERE timestamp >= NOW() - INTERVAL '12' HOUR
ORDER BY index1, double1
```

按 index1（随机局号）和 double1（序号）去重，按序号排序。出现 practice 的整局排除。检查时间窗截断、缺号、无结束事件和 _sample_interval，抽样或缺失的局单独标注。blob1 至 4 为版本、模式、事件、章节。vs1 缺少以下字段，不能填零参与对比。

## vs2 的 CSV 整数向量

枚举按客户端 js/balance.js 的列表从 1 编号，0 表示未知或无。数组顺序固定。新增枚举须同步 Worker 校验，禁止重排。

|列|内容|
|---|---|
|blob5|猎人、初始武器、当前 Boss 类型、死亡来源|
|blob6|每件武器五项，依次为武器、等级、进化、流派、流派等级|
|blob7 / 8|按 gear 顺序的穿戴标志、按 passives 顺序的等级|
|blob9 / 10|本章实际伤害、其中对 Boss 的伤害。依次为 bolt garlic orbit nova acidSpray frost meteor chain sickle lance mine totem drone gravity flame prism pet gear lantern other|
|blob11|有效回复，依次为 regen kill weapon heart shop warden other dressing pet revive|
|blob12|访问、刷新、无非补给商品、非补给都买不起、能买未买、最近打开时刻和最长间隔（毫秒）|
|blob13|当前血量万分比、血量上限、本章最低万分比、本分钟区间最低万分比、本章实际损血、区间毫秒|
|blob14|当前可售数、非补给数、可负担非补给数、前四件可售商品价格（不足补零）|
|blob15|当前单次 Boss 战实际伤害，顺序同 blob9|

## 计算

- 同局同章累计量取末条，禁止把每分钟快照相加。无尽模式跨场景连续累计。区间最低血量只在 minute 后重置。
- 同章两次快照的 blob9 差值乘 1000 除以 double2 差值，得到区间各来源 DPS。排除零时长。中途拿到武器时这是区间贡献，不能当成持有期间 DPS。
- 只对 boss 事件计算击杀时间 double19 毫秒。单场各来源 DPS 用 blob15 乘 1000 除以 double19，排除零时长。死亡或退出时 double20 大于零表示有 Boss 记录，单列未完成战斗。不要把 blob10 再加到 blob9。
- 同模式、同章、相近构筑比较 double15 / double7 满血占比和 double17 / double7 长时间静止占比，排除零分母。静止不能证明玩家离开。结合 double8 / double7 非补给非锻造升级池耗尽占比和商店记录判断毕业。

本地验证使用 tools/test-balance.mjs、tools/test-worker.mjs 和客户端 tools/vs-balance-check.cjs（指定 VS_WORKER）。浏览器请求截获后经 Worker 写入模拟数据集。生产仍需核验真实入库和序号完整性。
