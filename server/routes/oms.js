// @ts-check
/**
 * OMS 账号与查询接口。
 * 账号密码只落在本机 data 目录，接口只回配置状态与查询结果，永远不回密码。
 */
import { omsClient } from '../lib/oms.js';

export function register(app, ctx) {
  const { asyncRoute } = ctx;

  app.get(
    '/api/oms/status',
    asyncRoute(async (_req, res) => {
      res.json(await omsClient.status());
    })
  );

  /* 保存账号：先登录验证，成功才落盘 */
  app.post(
    '/api/oms/account',
    asyncRoute(async (req, res) => {
      try {
        const status = await omsClient.saveAccount({
          username: req.body?.username,
          password: req.body?.password,
          baseUrl: req.body?.baseUrl,
        });
        res.json(status);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    })
  );

  /* 测试已有账号：强制重新登录一次 */
  app.post(
    '/api/oms/login',
    asyncRoute(async (_req, res) => {
      try {
        await omsClient.login(true);
        res.json(await omsClient.status());
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    })
  );

  app.delete(
    '/api/oms/account',
    asyncRoute(async (_req, res) => {
      res.json(await omsClient.clearAccount());
    })
  );

  /* 批量按主 SKU 查完整编码、品名和运营发起人（含已推进单据） */
  app.post(
    '/api/oms/resolve',
    asyncRoute(async (req, res) => {
      const status = await omsClient.status();
      if (!status.configured) {
        return res.status(400).json({ error: '尚未配置 OMS 账号', code: 'oms_not_configured' });
      }
      const raw = Array.isArray(req.body?.skus) ? req.body.skus : [];
      // 不截断：整批产品超过 50 组时，后面组的完整编码 / 品名 / 运营也必须能补上
      const skus = raw.map((s) => String(s || '').trim()).filter(Boolean);
      if (!skus.length) return res.status(400).json({ error: '没有需要查询的主 SKU' });
      const force = req.body?.force === true;
      const results = await omsClient.resolveMany(skus, { force });
      res.json({ results });
    })
  );

  /* 批量查设计单发起人（工作日报「运营」列）；单个失败降级为空，不整体报错 */
  app.post(
    '/api/oms/operators',
    asyncRoute(async (req, res) => {
      const status = await omsClient.status();
      if (!status.configured) {
        return res.status(400).json({ error: '尚未配置 OMS 账号', code: 'oms_not_configured' });
      }
      const raw = Array.isArray(req.body?.skus) ? req.body.skus : [];
      const skus = raw.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 100);
      if (!skus.length) return res.json({ operators: {} });
      const operators = await omsClient.resolveOperators(skus);
      res.json({ operators });
    })
  );
}
