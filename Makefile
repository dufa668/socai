# socai 安装/更新快捷入口（细节见 AGENTS.md「安装」与 install.sh）

.PHONY: help install verify check update host

help: ## 列出可用命令
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  make %-8s %s\n", $$1, $$2}'

install: ## 装到全部宿主（cursor/trae/workbuddy，软链）
	./install.sh

verify: ## 只校验已装路径，不改文件（全 ✓ 则无需重装）
	./install.sh --verify

check: verify ## 同 verify（`make` 裸跑即检查）

update: ## 项目更新后一条龙：pull --rebase → install → verify
	git pull --rebase
	./install.sh
	./install.sh --verify

host: HOST=all ## 装单个宿主：make host HOST=cursor|trae|workbuddy
	./install.sh --host=$(HOST)
