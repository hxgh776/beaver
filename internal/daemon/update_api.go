package daemon

// 应用内更新升级 API（v6）：
//   GET  /api/update/check[?force=1] — 检查 GitHub Releases 最新版本
//   GET  /api/update/status          — 查询下载/校验/就绪/错误实时进度
//   POST /api/update/download        — 触发异步下载与 SHA256 校验
//   POST /api/update/cancel          — 取消正在进行的下载
//   POST /api/update/apply           — 原子替换可执行文件并触发重启

func registerUpdateRoutes(rt *Router, d *Daemon) {
	rt.Get("/api/update/check", func(ctx *RequestContext) {
		force := ctx.Query.Get("force") == "1" || ctx.Query.Get("force") == "true"
		res, err := d.Updater.Check(ctx.Req.Context(), force)
		if err != nil {
			SendError(ctx.Res, 502, err.Error(), "UPDATE_CHECK_FAILED")
			return
		}
		SendJSON(ctx.Res, 200, res)
	})

	rt.Get("/api/update/status", func(ctx *RequestContext) {
		SendJSON(ctx.Res, 200, d.Updater.Status())
	})

	rt.Post("/api/update/download", func(ctx *RequestContext) {
		progress, err := d.Updater.StartDownload(ctx.Req.Context())
		if err != nil {
			SendError(ctx.Res, 400, err.Error(), "UPDATE_DOWNLOAD_FAILED")
			return
		}
		SendJSON(ctx.Res, 200, progress)
	})

	rt.Post("/api/update/cancel", func(ctx *RequestContext) {
		SendJSON(ctx.Res, 200, d.Updater.Cancel())
	})

	rt.Post("/api/update/apply", func(ctx *RequestContext) {
		if err := d.Updater.Apply(); err != nil {
			SendError(ctx.Res, 400, err.Error(), "UPDATE_APPLY_FAILED")
			return
		}
		SendJSON(ctx.Res, 200, map[string]any{"ok": true, "restarting": true})
	})
}
