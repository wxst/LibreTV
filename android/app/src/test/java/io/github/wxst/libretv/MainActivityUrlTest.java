package io.github.wxst.libretv;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class MainActivityUrlTest {

    @Test
    public void normalizeSiteUrl_basicAndUppercase() {
        assertEquals("https://tv.example.com/", MainActivity.normalizeSiteUrl("tv.example.com"));
        assertEquals("https://tv.example.com/", MainActivity.normalizeSiteUrl("  HTTPS://TV.EXAMPLE.COM  "));
        assertEquals("http://tv.example.com/", MainActivity.normalizeSiteUrl("HTTP://Tv.Example.Com"));
    }

    @Test
    public void normalizeSiteUrl_ports() {
        assertEquals("http://tv.example.com/", MainActivity.normalizeSiteUrl("http://tv.example.com:80"));
        assertEquals("https://tv.example.com/", MainActivity.normalizeSiteUrl("https://tv.example.com:443"));
        assertEquals("https://tv.example.com:8443/", MainActivity.normalizeSiteUrl("https://tv.example.com:8443"));
        assertEquals("http://tv.example.com:8080/", MainActivity.normalizeSiteUrl("http://tv.example.com:8080"));
        assertEquals("https://tv.example.com:8080/app/", MainActivity.normalizeSiteUrl("tv.example.com:8080/app"));
    }

    @Test
    public void normalizeSiteUrl_subpathsAndTrailingSlashes() {
        assertEquals("https://tv.example.com/libretv/", MainActivity.normalizeSiteUrl("https://tv.example.com/libretv"));
        assertEquals("https://tv.example.com/libretv/", MainActivity.normalizeSiteUrl("https://tv.example.com/libretv/"));
        assertEquals("https://tv.example.com/a/b/", MainActivity.normalizeSiteUrl("https://tv.example.com/a/b///"));
        assertEquals("http://localhost:8080/", MainActivity.normalizeSiteUrl("http://localhost:8080"));
    }

    @Test
    public void normalizeSiteUrl_lanHostsAndIpv6Literals() {
        assertEquals("http://nas:8080/", MainActivity.normalizeSiteUrl("http://nas:8080"));
        assertEquals("http://nas/", MainActivity.normalizeSiteUrl("http://nas:80"));
        assertEquals("http://libretv/", MainActivity.normalizeSiteUrl("http://libretv"));
        assertEquals("https://libretv/tv/", MainActivity.normalizeSiteUrl("https://libretv/tv"));
        assertEquals("https://nas:8080/", MainActivity.normalizeSiteUrl("nas:8080"));
        assertEquals("http://home-nas:3000/app/", MainActivity.normalizeSiteUrl("http://HOME-NAS:3000/app"));
        assertEquals("http://[::1]:8080/", MainActivity.normalizeSiteUrl("http://[::1]:8080"));
        assertEquals("http://[::1]/", MainActivity.normalizeSiteUrl("http://[::1]:80"));
        assertEquals("https://[2001:db8::1]:8443/tv/", MainActivity.normalizeSiteUrl("https://[2001:DB8::1]:8443/tv"));
        assertEquals("https://[::1]:8080/", MainActivity.normalizeSiteUrl("[::1]:8080"));
        assertEquals("http://[::ffff:192.168.1.10]:8080/", MainActivity.normalizeSiteUrl("http://[::ffff:192.168.1.10]:8080"));
    }

    @Test
    public void normalizeSiteUrl_invalidInputs() {
        assertNull(MainActivity.normalizeSiteUrl(null));
        assertNull(MainActivity.normalizeSiteUrl(""));
        assertNull(MainActivity.normalizeSiteUrl("   "));
        assertNull(MainActivity.normalizeSiteUrl("has space.com"));
        assertNull(MainActivity.normalizeSiteUrl("notahost"));
        assertNull(MainActivity.normalizeSiteUrl("notahost/path"));
        assertNull(MainActivity.normalizeSiteUrl("http://-bad"));
        assertNull(MainActivity.normalizeSiteUrl("http://bad-"));
        assertNull(MainActivity.normalizeSiteUrl("http://bad_host:8080"));
        assertNull(MainActivity.normalizeSiteUrl("http://[:::]"));
        assertNull(MainActivity.normalizeSiteUrl("http://[1:2:3:4:5:6:7]"));
        assertNull(MainActivity.normalizeSiteUrl("http://[::ffff:999.0.0.1]"));
        assertNull(MainActivity.normalizeSiteUrl("ftp://tv.example.com"));
        assertNull(MainActivity.normalizeSiteUrl("javascript:alert(1)"));
        assertNull(MainActivity.normalizeSiteUrl("https://tv.example.com:0"));
        assertNull(MainActivity.normalizeSiteUrl("https://tv.example.com:99999"));
        assertNull(MainActivity.normalizeSiteUrl("https://tv.example.com:abc"));
    }

    @Test
    public void isSameSite_schemeHostAndEffectivePort() {
        assertTrue(MainActivity.isSameSite("https://tv.example.com/", "https://tv.example.com/player.html?id=1"));
        assertTrue(MainActivity.isSameSite("https://tv.example.com/", "HTTPS://TV.EXAMPLE.COM:443/watch"));
        assertTrue(MainActivity.isSameSite("http://tv.example.com/", "http://tv.example.com:80/index.html"));
        assertTrue(MainActivity.isSameSite("https://tv.example.com:8443/", "https://tv.example.com:8443/a/b"));

        assertFalse(MainActivity.isSameSite("https://tv.example.com/", "http://tv.example.com/"));
        assertFalse(MainActivity.isSameSite("https://tv.example.com/", "https://other.example.com/"));
        assertFalse(MainActivity.isSameSite("https://tv.example.com/", "https://tv.example.com:8443/"));
        assertFalse(MainActivity.isSameSite("http://tv.example.com:80/", "http://tv.example.com:443/"));
        assertFalse(MainActivity.isSameSite("https://tv.example.com/", "mailto:test@example.com"));
        assertFalse(MainActivity.isSameSite(null, "https://tv.example.com/"));
        assertFalse(MainActivity.isSameSite("https://tv.example.com/", null));
        assertFalse(MainActivity.isSameSite("https://tv.example.com/", "not a valid uri"));
    }

    @Test
    public void normalizeSiteUrl_stripsIndexHtmlAndPreservesOtherHtmlFiles() {
        assertEquals("https://tv.example.com/", MainActivity.normalizeSiteUrl("https://tv.example.com/index.html"));
        assertEquals("https://tv.example.com/sub/", MainActivity.normalizeSiteUrl("https://tv.example.com/sub/index.html"));
        assertEquals("https://tv.example.com/sub/", MainActivity.normalizeSiteUrl("https://tv.example.com/sub/INDEX.HTML"));
        assertEquals("https://tv.example.com/sub/", MainActivity.normalizeSiteUrl("https://tv.example.com/sub/index.html?x=1#top"));
        assertEquals("https://tv.example.com/player.html", MainActivity.normalizeSiteUrl("https://tv.example.com/player.html"));
        assertEquals("https://tv.example.com/sub/about.html", MainActivity.normalizeSiteUrl("https://tv.example.com/sub/about.html"));
        assertEquals("https://tv.example.com/sub/myindex.html", MainActivity.normalizeSiteUrl("https://tv.example.com/sub/myindex.html"));
    }

    @Test
    public void classifyExternalNavigation_enforcesSchemeAllowlistSubframeBlockAndRedirectPrompt() {
        // 同源放行 WebView 内部加载
        assertEquals("allow_in_webview", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "https://tv.example.com/player.html?id=1", true, false));
        assertEquals("allow_in_webview", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "https://tv.example.com/embed.html", false, false));

        // 主框架跨源重定向（含 http->https / www 切换 / 换域 301）应弹窗引导更新
        assertEquals("prompt_site_redirect", MainActivity.classifyExternalNavigation(
                "http://tv.example.com/", "https://tv.example.com/", true, true));
        assertEquals("prompt_site_redirect", MainActivity.classifyExternalNavigation(
                "http://tv.example.com/", "https://tv.example.com/", true, false));
        assertEquals("prompt_site_redirect", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "https://www.tv.example.com/", true, false));
        assertEquals("prompt_site_redirect", MainActivity.classifyExternalNavigation(
                "https://www.tv.example.com/", "https://tv.example.com/", true, false));
        assertEquals("prompt_site_redirect", MainActivity.classifyExternalNavigation(
                "https://old.example.com/", "https://new.example.net/", true, true));

        // 主框架外链仅放行 http/https 和非重定向 mailto
        assertEquals("open_external", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "https://movie.douban.com/subject/123/", true, false));
        assertEquals("open_external", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "mailto:admin@example.com", true, false));
        assertEquals("block", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "mailto:admin@example.com", true, true));

        // 非主框架（iframe）跨源绝不拉起外部应用
        assertEquals("block", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "https://evil.example.com/", false, false));
        assertEquals("block", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "https://evil.example.com/", false, true));
        assertEquals("block", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "mailto:evil@example.com", false, false));

        // 危险协议一律拦截
        assertEquals("block", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "intent://scan/#Intent;scheme=zxing;end", true, false));
        assertEquals("block", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "javascript:alert(1)", true, false));
        assertEquals("block", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "file:///etc/passwd", true, false));
        assertEquals("block", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "content://io.github.wxst.libretv.updateprovider/update/libretv-update.apk", true, false));
        assertEquals("block", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "tel:10086", true, false));
        assertEquals("block", MainActivity.classifyExternalNavigation(
                "https://tv.example.com/", "https://evil.example.com/\r\nX:1", true, false));

        // 非重定向 HTTPS -> HTTP 降级不当作自动升级引导
        assertFalse(MainActivity.isRelatedSiteUpgrade("https://tv.example.com/", "http://tv.example.com/"));
        assertTrue(MainActivity.isRelatedSiteUpgrade("http://tv.example.com/", "https://tv.example.com/"));
        assertTrue(MainActivity.isRelatedSiteUpgrade("https://tv.example.com/", "https://www.tv.example.com/"));
    }
}
