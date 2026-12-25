'use strict';
'require view';
'require form';
'require uci';
'require network';
'require ui';
'require dom';
'require fs';
'require poll';

var config = 'device-gateway';
var statusPath = '/tmp/device-gateway.status';
var ipv6StatusPath = '/tmp/device-gateway.ipv6.status';
var gatewayStatusPath = '/tmp/device-gateway.gateways';
var devicesPath = '/tmp/device-gateway.devices';

function isIPv4(ip) {
	var parts = ip.split('.');
	return parts.length === 4 && parts.every(function(octet) {
		return /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255;
	});
}

function isIPv6(ip) {
	if (ip == '::' || ip.indexOf(':::') >= 0 || !/^[0-9a-f:]+$/i.test(ip) || ip.indexOf(':') < 0 || ip.length > 45 || (ip.match(/::/g) || []).length > 1)
		return false;
	var compressed = ip.indexOf('::') >= 0;
	var groups = ip.split(':').filter(Boolean);
	if (!groups.every(function(group) { return group.length <= 4; }))
		return false;
	return compressed ? groups.length < 8 : groups.length == 8;
}

function saveMaps() {
	var tasks = [];
	document.getElementById('maincontent').querySelectorAll('.cbi-map').forEach(function(map) {
		tasks.push(dom.callClassMethod(map, 'save'));
	});
	return Promise.all(tasks);
}

return view.extend({
	handleSave: function() {
		// LuCI's "Save" action only stages changes. Do not rebuild dnsmasq here:
		// /etc/config/device-gateway still contains the previously committed data.
		return saveMaps();
	},

	handleSaveApply: function(ev, mode) {
		if (this.gatewayChanges && !this.gatewayChanges())
			return Promise.resolve();
		return saveMaps()
			.then(function() { return ui.changes.apply(mode == '0'); });
	},

	load: function() {
		return Promise.all([
			uci.load('device-gateway'),
			network.getHostHints(),
			network.getNetwork('lan'),
			fs.read(statusPath).catch(function() { return ''; }),
			fs.read(ipv6StatusPath).catch(function() { return ''; }),
			fs.read(gatewayStatusPath).catch(function() { return ''; }),
			fs.read(devicesPath).catch(function() { return ''; })
		]);
	},

	render: function(data) {
		var hints = data[1];
		var lan = data[2];
		var lanIp = lan ? lan.getIPAddr() : null;
		var hosts = {};
		var m = new form.Map('device-gateway', _('设备网关增强'),
			_('按设备配置 IPv4 DHCP 参数和 IPv6 策略路由。IPv4、IPv6 可独立启停；IPv6 按 LAN 入站 MAC 分流，兼容 SLAAC 与临时隐私地址。'));

		var g = m.section(form.NamedSection, 'main', 'settings', _('全局设置'));
		g.anonymous = true;
		g.addremove = false;

		var o = g.option(form.Flag, 'ipv4_enabled', _('启用 IPv4 设备规则'));
		o.default = '1';
		o.rmempty = false;
		o.cfgvalue = function() {
			var value = uci.get(config, 'main', 'ipv4_enabled');
			return value == null ? (uci.get(config, 'main', 'enabled') || '1') : value;
		};
		o.description = _('关闭后仅撤销插件生成的 DHCP 规则；IPv6 设置独立保留。');

		var ipv6Enabled = g.option(form.Flag, 'ipv6_enabled', _('启用 IPv6 设备分流'));
		ipv6Enabled.default = '0';
		ipv6Enabled.rmempty = false;
		ipv6Enabled.description = _('使用独立 nftables 表和 IPv6 路由表；关闭后只清理插件自己的 IPv6 运行规则。');

		var healthEnabled = g.option(form.Flag, 'health_enabled', _('启用网关健康检测'));
		healthEnabled.default = '1';
		healthEnabled.rmempty = false;
		healthEnabled.description = _('只检测并记录状态。故障切换默认关闭，当前版本不自动更改设备网关。');

		var healthInterval = g.option(form.Value, 'health_interval', _('检测间隔（秒）'));
		healthInterval.datatype = 'range(5,3600)';
		healthInterval.default = '30';
		healthInterval.rmempty = false;

		var presets = m.section(form.TableSection, 'gateway_preset', _('网关预设'));
		presets.anonymous = true;
		presets.addremove = true;
		var defaultGatewayLabel = lanIp ? _('默认网关 · %s').format(lanIp) : _('默认网关');
		function isDefaultAddress(address) {
			return Boolean(lanIp && address === lanIp);
		}
		presets.filter = function(id) {
			return !isDefaultAddress(uci.get(config, id, 'address'));
		};
		presets.description = lanIp
			? _('默认网关 · %s（当前 LAN 地址，只读）').format(lanIp)
			: _('默认网关（继承当前网络的 DHCP 设置）');
		presets.renderSectionAdd = function() { return E([]); };
		var renderPresets = presets.renderContents;
		presets.renderContents = function() {
			var section = renderPresets.apply(this, arguments);
			var table = section.querySelector('table');
			var labelInput = E('input', { type: 'text', 'class': 'cbi-input-text', style: 'width:100%', placeholder: _('例如：旁路由 A'), 'aria-label': _('旁路由名称') });
			var addressInput = E('input', { type: 'text', 'class': 'cbi-input-text', style: 'width:100%', placeholder: _('IPv4 地址'), 'aria-label': _('旁路由 IPv4 地址') });
			var address6Input = E('input', { type: 'text', 'class': 'cbi-input-text', style: 'width:100%', placeholder: _('IPv6 地址（可选）'), 'aria-label': _('旁路由 IPv6 地址') });
			var error = E('div', { role: 'alert' });
			function openForm() {
				entry.style.display = '';
				opener.style.display = 'none';
				open.setAttribute('aria-expanded', 'true');
				labelInput.focus();
			}
			var open = E('button', {
				type: 'button', 'class': 'btn cbi-button cbi-button-neutral',
				title: _('新增旁路由表单'),
				'aria-expanded': 'false', 'aria-controls': 'device-gateway-preset-form',
				disabled: m.readonly || null,
				click: openForm
			}, _('添加'));
			var confirm = E('button', {
				type: 'button', 'class': 'cbi-button cbi-button-add',
				disabled: m.readonly || null,
				click: function() {
					if (entry.style.display === 'none') {
						openForm();
						return;
					}
					var label = labelInput.value.trim();
					var address = addressInput.value.trim();
					var address6 = address6Input.value.trim();
					var invalid = !label ? _('请输入预设名称。')
						: (!address && !address6) ? _('请至少填写一个 IPv4 或 IPv6 网关地址。')
						: (address && !isIPv4(address)) ? _('请输入有效的 IPv4 地址。')
						: (address6 && !isIPv6(address6)) ? _('请输入有效的 IPv6 地址。')
						: (address && isDefaultAddress(address)) ? _('这是默认 IPv4 网关地址，无需另建预设。')
						: (address && presetAddressExists(null, address)) ? _('这个 IPv4 地址已在网关预设中。')
						: (address6 && presetIPv6Exists(null, address6)) ? _('这个 IPv6 地址已在网关预设中。') : '';
					error.textContent = invalid;
					if (invalid)
						return;

					confirm.disabled = true;
					return m.save(function() {
						var key = 'gw_' + Date.now().toString(36);
						while (uci.get(config, key))
							key += 'x';
						uci.add(config, 'gateway_preset', key);
						uci.set(config, key, 'label', label);
						if (address) uci.set(config, key, 'address', address);
						if (address6) uci.set(config, key, 'ipv6_gateway', address6);
					}).catch(function() {
						confirm.disabled = false;
					});
				}
			}, _('添加网关'));
			var cancel = E('button', {
				type: 'button', 'class': 'btn cbi-button',
				click: function() {
					labelInput.value = '';
					addressInput.value = '';
					address6Input.value = '';
					error.textContent = '';
					entry.style.display = 'none';
					opener.style.display = '';
					open.setAttribute('aria-expanded', 'false');
					open.focus();
				}
			}, _('取消'));
			function presetActionCell(button) {
				return E('td', { 'class': 'td cbi-section-table-cell nowrap cbi-section-actions' }, E('div', {}, button));
			}
			var columnCount = table.tHead && table.tHead.rows.length ? table.tHead.rows[0].cells.length : 4;
			var openerCells = [];
			while (openerCells.length < Math.max(1, columnCount - 1))
				openerCells.push(E('td', { 'class': 'td' }));
			openerCells.push(presetActionCell(open));
			var entryCells = [
				E('td', { 'class': 'td cbi-value-field cbi-section-table-cell', 'data-title': _('名称') }, labelInput),
				E('td', { 'class': 'td cbi-value-field cbi-section-table-cell', 'data-title': _('IPv4 地址') }, addressInput),
				E('td', { 'class': 'td cbi-value-field cbi-section-table-cell', 'data-title': _('IPv6 下一跳') }, address6Input)
			];
			while (entryCells.length < Math.max(1, columnCount - 1))
				entryCells.push(E('td', { 'class': 'td' }));
			entryCells.push(presetActionCell(cancel));
			var opener = E('tr', { 'class': 'tr cbi-section-table-row' }, openerCells);
			var entry = E('tr', { 'class': 'tr cbi-section-table-row', id: 'device-gateway-preset-form', style: 'display:none' }, entryCells);
			var rows = table.tBodies[0] || table.createTBody();
			rows.append(opener, entry);
			var actions = E('div', { 'class': 'cbi-section-create cbi-tblsection-create' }, [confirm, error]);
			section.appendChild(actions);
			return section;
		};
		var presetName = presets.option(form.Value, 'label', _('名称'));
		presetName.editable = true;
		presetName.rmempty = false;
		var presetIp = presets.option(form.Value, 'address', _('IPv4 地址'));
		presetIp.editable = true;
		presetIp.rmempty = true;
		presetIp.datatype = 'ip4addr';
		function presetAddressExists(id, value) {
			return presets.cfgsections().some(function(other) {
				return other !== id && (presetIp.formvalue(other) || uci.get(config, other, 'address')) === value;
			});
		}
		presetIp.validate = function(id, value) {
			if (!value)
				return true;
			if (!isIPv4(value))
				return _('请输入有效的 IPv4 地址。');
			if (isDefaultAddress(value))
				return _('这是默认网关地址，无需另建预设。');
			return presetAddressExists(id, value) ? _('这个地址已在网关预设中。') : true;
		};
		function presetIPv6Exists(id, value) {
			return presets.cfgsections().some(function(other) {
				return other !== id && (presetIp6.formvalue(other) || uci.get(config, other, 'ipv6_gateway')) === value;
			});
		}

		var presetIp6 = presets.option(form.Value, 'ipv6_gateway', _('IPv6 下一跳'));
		presetIp6.editable = true;
		presetIp6.rmempty = true;
		presetIp6.placeholder = _('例如 fe80::1（可留空）');
		presetIp6.validate = function(id, value) {
			if (!value)
				return true;
			value = value.trim();
			return isIPv6(value) ? (presetIPv6Exists(id, value) ? _('这个 IPv6 地址已在网关预设中。') : true) : _('请输入有效的 IPv6 下一跳地址。');
		};
		var presetIf = presets.option(form.Value, 'ipv6_ifname', _('IPv6 出口接口'));
		presetIf.editable = true;
		presetIf.rmempty = true;
		presetIf.placeholder = _('默认使用 LAN bridge');
		var health4 = presets.option(form.Value, 'health_target4', _('IPv4 检测目标'));
		health4.editable = true;
		health4.rmempty = true;
		health4.placeholder = _('默认检测 IPv4 网关');
		health4.validate = function(id, value) { return !value || isIPv4(value.trim()) ? true : _('请输入有效的 IPv4 检测地址。'); };
		var health6 = presets.option(form.Value, 'health_target6', _('IPv6 检测目标'));
		health6.editable = true;
		health6.rmempty = true;
		health6.placeholder = _('默认检测 IPv6 下一跳');
		health6.validate = function(id, value) { return !value || isIPv6(value.trim()) ? true : _('请输入有效的 IPv6 检测地址。'); };

		var s = m.section(form.TableSection, 'rule', _('设备规则'));
		s.anonymous = true;
		s.addremove = true;
		s.sortable = true;
		s.nodescriptions = true;
		s.addbtntitle = _('添加设备');
		s.description = _('固定私有 MAC 可以正常使用；IPv6 按入站以太网源 MAC 匹配，可覆盖设备的 SLAAC 和临时隐私地址。随机 MAC 会被视为另一台设备。');

		o = s.option(form.Flag, 'enabled', _('启用'));
		var ruleEnabled = o;
		o.default = '1';
		o.rmempty = false;
		o.editable = true;
		var ruleIPv4Enabled = s.option(form.Flag, 'ipv4_enabled', _('IPv4'));
		ruleIPv4Enabled.default = '1';
		ruleIPv4Enabled.rmempty = false;
		ruleIPv4Enabled.editable = true;
		var ruleIPv6Enabled = s.option(form.Flag, 'ipv6_enabled', _('IPv6'));
		ruleIPv6Enabled.default = '1';
		ruleIPv6Enabled.rmempty = false;
		ruleIPv6Enabled.editable = true;

		var nameOpt = s.option(form.Value, 'name', _('设备名称'));
		nameOpt.placeholder = _('例如：客厅电视');
		nameOpt.rmempty = true;
		nameOpt.editable = true;

		var mac = s.option(form.ListValue, 'mac', _('设备 / MAC'));
		mac.editable = true;
		mac.rmempty = false;
		mac.datatype = 'macaddr';
		mac.description = _('可以从在线设备中选择，也可以手工输入 MAC 地址。');
		var discovered = {};
		var discoveredState = {};
		(data[6] || '').split('\n').forEach(function(line) {
			var fields = line.split('\t');
			if (fields.length < 4 || fields[2] !== 'ipv6')
				return;
			var key = fields[0].toLowerCase();
			discovered[key] = discovered[key] || [];
			discoveredState[key] = fields[3];
			if (discovered[key].indexOf(fields[1]) < 0)
				discovered[key].push(fields[1]);
		});
		hints.getMACHints(false).forEach(function(hint) {
			var value = hint[0].toLowerCase();
			var ip = hints.getIPAddrByMACAddr(hint[0]);
			var ipv6 = discovered[value] || [];
			var label = [hint[1], ip, ipv6.length ? _('IPv6 %s').format(ipv6.join(', ')) : '', discoveredState[value] ? _('邻居 %s').format(discoveredState[value]) : '', hint[0]].filter(function(v) { return v; }).join(' · ');
			hosts[value] = { name: hint[1], ip: ip, ipv6: ipv6 };
			mac.value(value, label);
		});
		Object.keys(discovered).forEach(function(value) {
			if (hosts[value]) return;
			var ips = discovered[value];
			hosts[value] = { ipv6: ips };
			mac.value(value, _('已发现 IPv6 设备 · %s · %s · %s').format(value, ips.join(', '), discoveredState[value] || ''));
		});
		mac.cfgvalue = function(section_id) {
			return (uci.get('device-gateway', section_id, 'mac') || '').toLowerCase();
		};
		mac.validate = function(section_id, value) {
			value = (value || '').toLowerCase();
			for (var i = 0; i < s.cfgsections().length; i++) {
				var sid = s.cfgsections()[i];
				if (sid != section_id && (mac.formvalue(sid) || '').toLowerCase() == value)
					return _('该 MAC 地址已经存在规则中。');
			}
			return true;
		};

		mac.write = function(section_id, value) {
			value = value.toLowerCase();
			uci.set('device-gateway', section_id, 'mac', value);
			if (!uci.get('device-gateway', section_id, 'name')) {
				var hostname = hints.getHostnameByMACAddr(value);
				if (hostname)
					uci.set('device-gateway', section_id, 'name', hostname);
			}
			if (!uci.get('device-gateway', section_id, 'ip')) {
				var ip = hints.getIPAddrByMACAddr(value);
				if (ip)
					uci.set('device-gateway', section_id, 'ip', ip);
			}
		};

		var ipOpt = s.option(form.Value, 'ip', _('固定 IP'));
		ipOpt.datatype = 'ip4addr';
		ipOpt.rmempty = true;
		ipOpt.placeholder = _('选择设备后自动填写');
		ipOpt.editable = true;
		ipOpt.validate = function(section_id, value) {
			for (var i = 0; i < s.cfgsections().length; i++) {
				var sid = s.cfgsections()[i];
				if (value && sid != section_id && ipOpt.formvalue(sid) == value)
					return _('该固定 IP 已被另一条规则使用。');
			}
			return true;
		};

		mac.onchange = function(ev, section_id, value) {
			var host = hosts[(value || '').toLowerCase()] || {};
			var ipElem = ipOpt.getUIElement(section_id);
			var nameElem = nameOpt.getUIElement(section_id);
			if (ipElem && host.ip)
				ipElem.setValue(host.ip);
			if (nameElem && !nameElem.getValue() && host.name)
				nameElem.setValue(host.name);
		};

		var gateway = s.option(form.ListValue, 'gateway_mode', _('指定网关'));
		gateway.editable = true;
		gateway.rmempty = false;
		gateway.default = 'inherit';
		var renderGateway = gateway.renderWidget;
		gateway.renderWidget = function(id, index, value) {
			this.keylist = [];
			this.vallist = [];
			this.value('inherit', defaultGatewayLabel);
			uci.sections(config, 'gateway_preset').forEach(function(preset) {
				if (preset.label && preset.address && !isDefaultAddress(preset.address))
					gateway.value(preset['.name'], preset.label + ' · ' + preset.address);
			});
			if (value && this.keylist.indexOf(value) < 0)
				this.value(value, value.indexOf('legacy:') === 0
					? _('旧规则 · %s').format(value.slice(7))
					: _('缺失的预设 · %s').format(value));
			return renderGateway.call(this, id, index, value);
		};
		gateway.cfgvalue = function(id) {
			var mode = uci.get(config, id, 'gateway_mode');
			var legacy = uci.get(config, id, 'gateway');
			// Present the migrated main-router preset as the single default choice.
			// Keep its stored binding until the user changes this device's selection.
			if (isDefaultAddress(mode ? uci.get(config, mode, 'address') : legacy))
				return 'inherit';
			return mode || (legacy ? 'legacy:' + legacy : 'inherit');
		};
		gateway.write = function(id, value) {
			if (value.indexOf('legacy:') === 0) {
				uci.unset(config, id, 'gateway_mode');
				uci.set(config, id, 'gateway', value.slice(7));
			}
			else {
				uci.set(config, id, 'gateway_mode', value);
				uci.unset(config, id, 'gateway');
			}
		};

		var gateway6 = s.option(form.ListValue, 'ipv6_gateway_mode', _('IPv6 出口'));
		gateway6.editable = true;
		gateway6.rmempty = false;
		gateway6.default = 'inherit';
		var renderGateway6 = gateway6.renderWidget;
		gateway6.renderWidget = function(id, index, value) {
			this.keylist = [];
			this.vallist = [];
			this.value('inherit', _('继承当前 IPv6 默认路由'));
			uci.sections(config, 'gateway_preset').forEach(function(preset) {
				if (preset.label && preset.ipv6_gateway)
					gateway6.value(preset['.name'], preset.label + ' · ' + preset.ipv6_gateway);
			});
			if (value && this.keylist.indexOf(value) < 0)
				this.value(value, _('缺失的 IPv6 网关预设 · %s').format(value));
			return renderGateway6.call(this, id, index, value);
		};
		gateway6.cfgvalue = function(id) { return uci.get(config, id, 'ipv6_gateway_mode') || 'inherit'; };
		gateway6.write = function(id, value) { uci.set(config, id, 'ipv6_gateway_mode', value || 'inherit'); };
		function references(id) {
			return s.cfgsections().filter(function(rule) {
				return (gateway.formvalue(rule) || gateway.cfgvalue(rule)) === id ||
					(gateway6.formvalue(rule) || gateway6.cfgvalue(rule)) === id;
			}).length;
		}
		var removePreset = presets.handleRemove;
		presets.handleRemove = function(id, ev) {
			if (references(id)) {
				ui.addNotification(null, E('p', _('这个预设仍有设备在用，请先更改这些设备的网关。')));
				return Promise.resolve();
			}
			return removePreset.call(this, id, ev);
		};
		this.gatewayChanges = function() {
			var affected = presets.cfgsections().filter(function(id) {
				var current4 = uci.get(config, id, 'address');
				var current6 = uci.get(config, id, 'ipv6_gateway');
				return (current4 && current4 !== presetIp.formvalue(id)) ||
					(current6 && current6 !== presetIp6.formvalue(id));
			}).reduce(function(count, id) { return count + references(id); }, 0);
			return !affected || window.confirm(_('修改网关预设会影响 %s 台设备。继续应用？').format(affected));
		};

		var dnsChoices = {
			inherit: _('继承当前网络的 DNS'),
			ali: _('阿里 DNS · 223.5.5.5 / 223.6.6.6'),
			tencent: _('腾讯 DNSPod · 119.29.29.29'),
			'114': _('114 DNS · 114.114.114.114')
		};
		function isDnsChoice(value) {
			return Object.prototype.hasOwnProperty.call(dnsChoices, value);
		}
		var dnsOpt = s.option(form.Value, 'dns_mode', _('指定 DNS'));
		dnsOpt.rmempty = false;
		dnsOpt.editable = true;
		dnsOpt.default = 'inherit';
		['inherit', 'ali', 'tencent', '114'].forEach(function(mode) {
			dnsOpt.value(mode, dnsChoices[mode]);
		});
		dnsOpt.validate = function(id, value) {
			if (isDnsChoice(value))
				return true;
			return value.trim() && value.trim().split(/[\s,]+/).every(isIPv4)
				? true : _('请输入一个或多个 IPv4 DNS，可用逗号分隔。');
		};
		dnsOpt.cfgvalue = function(id) {
			var mode = uci.get(config, id, 'dns_mode');
			if (isDnsChoice(mode))
				return mode;
			var value = uci.get(config, id, 'dns');
			return (Array.isArray(value) ? value.join(', ') : value) || 'inherit';
		};
		dnsOpt.write = function(id, value) {
			if (isDnsChoice(value)) {
				uci.set(config, id, 'dns_mode', value);
			}
			else {
				uci.set(config, id, 'dns_mode', 'custom');
				uci.set(config, id, 'dns', value.trim().split(/[\s,]+/).join(','));
			}
		};

		var dns6Mode = s.option(form.ListValue, 'ipv6_dns_mode', _('IPv6 DNS'));
		dns6Mode.editable = true;
		dns6Mode.rmempty = false;
		dns6Mode.default = 'inherit';
		dns6Mode.value('inherit', _('继承当前 IPv6 DNS'));
		dns6Mode.value('custom', _('指定 IPv6 DNS'));
		dns6Mode.description = _('自定义模式将该设备的传统 IPv6 UDP/TCP 53 查询转发到下方地址。DoH/DoT 不受影响。');
		dns6Mode.cfgvalue = function(id) { return uci.get(config, id, 'ipv6_dns_mode') || 'inherit'; };
		dns6Mode.write = function(id, value) { uci.set(config, id, 'ipv6_dns_mode', value || 'inherit'); };
		var dns6 = s.option(form.Value, 'ipv6_dns', _('自定义 IPv6 DNS 地址'));
		dns6.editable = true;
		dns6.rmempty = true;
		dns6.placeholder = _('例如 240c::6666；留空时使用继承');
		dns6.validate = function(id, value) {
			if (!value)
				return true;
			value = value.trim();
			if (/[\s,]/.test(value))
				return _('每台设备当前指定一个 IPv6 DNS 地址。');
			return isIPv6(value) ? true : _('请输入有效的 IPv6 DNS 地址。');
		};
		dns6.cfgvalue = function(id) {
			var value = uci.get(config, id, 'ipv6_dns');
			return Array.isArray(value) ? value.join(', ') : (value || '');
		};
		dns6.write = function(id, value) {
			uci.set(config, id, 'ipv6_dns', (value || '').trim().split(/[\s,]+/).filter(Boolean).join(','));
		};

		var status = E('p');
		var statusSummary = E('summary', { style: 'cursor:pointer' }, _('DHCP 同步记录'));
		var ipv6Status = E('p');
		var gatewayStatus = E('pre', { style: 'white-space:pre-wrap; overflow-wrap:anywhere' });
		var ipv6Summary = E('summary', { style: 'cursor:pointer' }, _('IPv6 状态与网关检测'));
		var ipv4On = uci.get(config, 'main', 'ipv4_enabled');
		if (ipv4On == null) ipv4On = uci.get(config, 'main', 'enabled') || '1';
		var ipv6On = uci.get(config, 'main', 'ipv6_enabled') || '0';
		var dashboard = E('section', { 'class': 'cbi-section', style: 'display:flex; gap:1em; flex-wrap:wrap; align-items:stretch' }, [
			E('div', { style: 'flex:1 1 13em; padding:1em; border:1px solid var(--border-color-medium); border-radius:.4em' }, [
				E('strong', {}, _('设备发现')),
				E('div', {}, _('%s 台已知设备').format(Object.keys(hosts).length)),
				E('small', {}, _('IPv6 地址与 NDP 邻居状态由 LAN 邻居表更新'))
			]),
			E('div', { style: 'flex:1 1 13em; padding:1em; border:1px solid var(--border-color-medium); border-radius:.4em' }, [
				E('strong', {}, _('IPv4 设备规则')),
				E('div', {}, ipv4On == '1' ? _('已启用') : _('已停用')),
				E('small', {}, _('DHCP 网关和 DNS 标签独立管理'))
			]),
			E('div', { style: 'flex:1 1 13em; padding:1em; border:1px solid var(--border-color-medium); border-radius:.4em' }, [
				E('strong', {}, _('IPv6 策略路由')),
				E('div', {}, ipv6On == '1' ? _('已启用') : _('已停用')),
				E('small', {}, _('%s 个网关预设').format(presets.cfgsections().length))
			])
		]);
		var diagnostics = E('details', { 'class': 'cbi-section' }, [statusSummary, status,
			E('p', {}, _('IPv4 状态：这是路由器侧 DHCP 加载记录，客户端采用新参数的时间取决于租约续期。')),
			ipv6Summary, ipv6Status, gatewayStatus
		]);
		function showStatus(value) {
			var next = value.trim() || _('暂无后台同步记录。');
			if (next === status.textContent)
				return;
			var failed = next.indexOf('错误：') >= 0;
			status.textContent = next;
			statusSummary.textContent = failed ? _('DHCP 同步失败') : _('DHCP 同步记录');
			if (failed)
				diagnostics.open = true;
		}
		showStatus(data[3]);
		function showIPv6Status(value) {
			var next = value.trim() || _('IPv6 服务尚无状态记录。');
			ipv6Status.textContent = next;
			if (next.indexOf('错误：') >= 0)
				diagnostics.open = true;
		}
		function showGatewayStatus(value) {
			var rows = value.trim().split('\n').filter(Boolean).map(function(line) {
				var fields = line.split('\t');
				if (fields.length < 5) return line;
				return fields[1] + ' · ' + fields[2].toUpperCase() + ' · ' +
					(fields[3] == 'online' ? _('在线') : _('离线')) + ' · ' + fields[4];
			});
			gatewayStatus.textContent = rows.length ? rows.join('\n') : _('暂无网关检测结果。');
		}
		showIPv6Status(data[4]);
		showGatewayStatus(data[5]);
		poll.add(function() {
			return Promise.all([
				fs.read(statusPath).then(showStatus).catch(function() {}),
				fs.read(ipv6StatusPath).then(showIPv6Status).catch(function() {}),
				fs.read(gatewayStatusPath).then(showGatewayStatus).catch(function() {})
			]);
		}, 5);
		var search = E('input', {
			type: 'search', 'class': 'cbi-input-text', placeholder: _('搜索设备名称、MAC 或地址'),
			'aria-label': _('搜索设备'), style: 'min-width:18em; max-width:100%;',
			input: function() {
				if (!contentRoot) return;
				var query = this.value.trim().toLowerCase();
				contentRoot.querySelectorAll('tr.cbi-section-table-row').forEach(function(row) {
					row.style.display = !query || row.textContent.toLowerCase().indexOf(query) >= 0 ? '' : 'none';
				});
			}
		});
		var contentRoot = null;
		function setAllEnabled(value) {
			s.cfgsections().forEach(function(id) {
				var element = ruleEnabled.getUIElement(id);
				if (element) element.setValue(value);
			});
		}
		function setAllFamily(option, value) {
			s.cfgsections().forEach(function(id) {
				var element = option.getUIElement(id);
				if (element) element.setValue(value);
			});
		}
		var batchBar = E('div', { 'class': 'cbi-section', style: 'display:flex; gap:.5em; align-items:center; flex-wrap:wrap; margin-bottom:1em' }, [
			E('strong', {}, _('设备批量管理')),
			search,
			E('button', { type: 'button', 'class': 'btn cbi-button cbi-button-apply', click: function() { setAllEnabled('1'); } }, _('启用全部设备规则')),
			E('button', { type: 'button', 'class': 'btn cbi-button cbi-button-neutral', click: function() { setAllEnabled('0'); } }, _('停用全部设备规则')),
			E('button', { type: 'button', 'class': 'btn cbi-button', click: function() { setAllFamily(ruleIPv4Enabled, '1'); } }, _('全部启用 IPv4')),
			E('button', { type: 'button', 'class': 'btn cbi-button', click: function() { setAllFamily(ruleIPv4Enabled, '0'); } }, _('全部停用 IPv4')),
			E('button', { type: 'button', 'class': 'btn cbi-button', click: function() { setAllFamily(ruleIPv6Enabled, '1'); } }, _('全部启用 IPv6')),
			E('button', { type: 'button', 'class': 'btn cbi-button', click: function() { setAllFamily(ruleIPv6Enabled, '0'); } }, _('全部停用 IPv6'))
		]);
		return m.render().then(function(content) {
			contentRoot = content;
			return E('div', {}, [dashboard, batchBar, content, diagnostics]);
		});
	}
});

