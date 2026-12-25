include $(TOPDIR)/rules.mk

LUCI_TITLE:=Device Gateway Enhanced
LUCI_DEPENDS:=+luci-base +nftables-json +kmod-nft-bridge +ip-full +flock +jsonfilter
LUCI_PKGARCH:=all
PKG_VERSION:=1.1.0
PKG_RELEASE:=1

include $(TOPDIR)/feeds/luci/luci.mk

define Package/luci-app-device-gateway/conffiles
/etc/config/device-gateway
endef

define Package/luci-app-device-gateway/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
/etc/init.d/device-gateway enable || exit 1
/etc/init.d/device-gateway-ipv6 enable || exit 1
/etc/init.d/device-gateway-discovery enable || exit 1
/etc/init.d/device-gateway-monitor enable || exit 1
/usr/libexec/device-gateway-sync --migrate || exit 1
/etc/init.d/device-gateway start || exit 1
/etc/init.d/device-gateway-ipv6 start || true
/etc/init.d/device-gateway-discovery restart || /etc/init.d/device-gateway-discovery start || true
/etc/init.d/device-gateway-monitor restart || /etc/init.d/device-gateway-monitor start || true
/etc/init.d/rpcd reload >/dev/null 2>&1 || true
exit 0
endef

define Package/luci-app-device-gateway/prerm
#!/bin/sh
[ "$${1:-}" = upgrade ] && exit 0
/etc/init.d/device-gateway-ipv6 stop >/dev/null 2>&1 || true
/etc/init.d/device-gateway stop >/dev/null 2>&1 || true
/etc/init.d/device-gateway-monitor stop >/dev/null 2>&1 || true
/etc/init.d/device-gateway-discovery stop >/dev/null 2>&1 || true
exit 0
endef

# call BuildPackage - OpenWrt buildroot signature

