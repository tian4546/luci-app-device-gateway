# Device Gateway Enhanced

为 ImmortalWrt 25.12.2 / OpenWrt 25.12 系列设计的 LuCI 设备网关管理插件。安装包使用 OpenWrt Buildroot 生成 APK。

## 功能

- 在线设备发现：读取 LAN 邻居表，展示 MAC、IPv4、所有已学习的 IPv6 地址和邻居状态；可搜索并批量启停设备规则。
- IPv4：沿用原版 DHCP 静态租约、按设备下发网关/DNS 标签、冲突检查和失败恢复。旧 UCI `enabled`、`gateway`、`dns` 字段继续识别。
- 设备级 IPv4 / IPv6 开关：任一协议停用时只清理该协议由插件管理的对象，另一协议继续工作。
- IPv6：设备 MAC 在 LAN bridge 入站匹配，可覆盖 SLAAC 和隐私地址；每个 IPv6 网关使用独立 mark、RPDB rule 和路由表。规则晚于常见 sing-box connmark 恢复阶段运行，避免测试中发现的 mark 覆盖问题。
- IPv6 DNS：可按设备透明转发传统 UDP/TCP 53 查询到指定 IPv6 DNS；继承模式不添加 DNS 规则。DoH/DoT 等加密 DNS 不会被重定向。
- 网关健康检测：分别检测 IPv4/IPv6 网关或自定义目标，记录在线/离线变化。故障切换默认关闭，当前版本只监测，不自动改路由。
- 生命周期：IPv4 DHCP 同步与 IPv6 路由服务分开运行。IPv6 关闭、配置无效或规则发布失败时，清理/回滚本插件 IPv6 对象，不改动 IPv4 服务。

## IPv6 工作方式

1. 独立 `bridge dgateway6` prerouting 表按 Ethernet 源 MAC 识别设备并写入 gateway mark。
2. 独立 `inet dgateway6` prerouting 链在优先级 100 重新写入 mark，晚于常见 filter、sing-box connmark restore 阶段，并先于路由查找。该处理不依赖 sing-box 存在。
3. `ip -6 rule` 以插件 mark 高四位选择专属路由表。每张表包含当前 LAN 的内核连接前缀和经指定 LAN 下一跳的默认路由，供回程路由回到客户端。
4. LAN/WAN6 网络热插拔和 network UCI reload 会重新读取当前 LAN 前缀，处理 PD 变化。

mark 使用高四位编码。服务启动前检查 mark、rule priority 和路由表占用；冲突时失败关闭。默认优先级为 8800 起，路由表为 42100 起，最多 12 个不同 IPv6 网关预设。插件只删除自己记录的规则、路由和具名 nft 表，不 flush 全局对象。

IPv6 分流默认关闭。启用前须确认旁路由 IPv6 下一跳已配置、可从 LAN 到达，并且旁路由能路由回客户端前缀。RA、DHCPv6、NDP 和 firewall4 配置由系统继续管理。

## UCI 配置

现有字段保持兼容，新增字段如下：

```uci
config settings 'main'
	option ipv6_enabled '0'
	option health_enabled '1'
	option health_interval '30'
	option health_failover '0'

config gateway_preset 'gw_side'
	option label '旁路由'
	option address '192.168.2.9'
	option ipv6_gateway 'fe80::be24:11ff:fe41:d658'
	option ipv6_ifname 'br-lan'
	option health_target4 '192.168.2.9'
	option health_target6 'fe80::be24:11ff:fe41:d658'

config rule 'device_example'
	option enabled '1'
	option mac 'bc:24:11:a4:83:9c'
	option ip '192.168.2.41'
	option gateway_mode 'inherit'
	option dns_mode 'inherit'
	option ipv6_gateway_mode 'gw_side'
	option ipv6_dns_mode 'custom'
	option ipv6_dns '240c::6666'
```

`ipv4_enabled` 缺省时沿用旧 `main.enabled`，避免升级覆盖现有行为。IPv6 gateway mode 为 `inherit` 时保留系统 IPv6 默认路由。

## 构建 APK

准备 ImmortalWrt/OpenWrt 25.12 Buildroot 和 LuCI feed，在本机执行：

```sh
./build-apk.sh /path/to/openwrt-25.12-buildroot
```

脚本会将本目录链接到 Buildroot 的 `package/luci-app-device-gateway`，调用标准 Buildroot package 编译流程，产物复制到 `dist/`。构建环境应启用目标 x86_64 配置并包含 `luci-base`、`nftables-json`、`kmod-nft-bridge`、`ip-full`、`flock` 和 `jsonfilter`。

## 安装、升级和回滚

- 安装/升级通过 APK 的标准包生命周期处理。IPv4 配置文件列为 conffile；原有设备规则和网关预设保留。
- 服务：`device-gateway` 管理 IPv4 DHCP；`device-gateway-ipv6` 管理 IPv6 nft/RPDB；`device-gateway-discovery` 更新邻居设备列表；`device-gateway-monitor` 更新网关状态。
- 分别停止 IPv4 或 IPv6 服务即可回滚对应运行规则。卸载时停止服务并清理插件拥有的 DHCP 标签/租约和 IPv6 nft/rule/route。
- 运行状态文件位于 `/tmp/device-gateway*.status` 和 `/tmp/device-gateway.gateways`。

## 依赖与限制

- IPv6 需要 nftables bridge family，包依赖 `kmod-nft-bridge`。
- 设备须固定使用其 MAC。客户端轮换随机 MAC 时会被视为不同设备。
- IPv6 DNS 通过 LAN 入站 MAC 对传统明文 DNS 53 端口做 DNAT，不修改 RA/DHCPv6。DoH、DoT 和应用内置加密 DNS 不受影响。
- 健康检测不做自动故障切换。多网关策略按设备规则显式选择，不会因某网关失联而自动迁移。
- 若 firewall4 启用了 flow offload，已建立连接可能在配置更新后继续沿用旧出口直到连接超时；插件不关闭或重写全局 offload 设置。目标设备仍需验证转发性能和 offload 行为。
- APK 构建、LuCI 交互、IPv4 回归、IPv6 多网关、PD 更新、NDP/PMTU、卸载/升级等验收仍需在目标 ImmortalWrt 25.12.2 环境完成。
