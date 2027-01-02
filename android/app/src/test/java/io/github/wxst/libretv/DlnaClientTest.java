package io.github.wxst.libretv;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.net.InetAddress;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import org.junit.Test;

public class DlnaClientTest {
    private static final String DESCRIPTION = "<?xml version=\"1.0\"?><root><device>"
            + "<friendlyName>客厅电视 &amp; 乐播</friendlyName><manufacturer>Hisense</manufacturer><modelName>E7K</modelName>"
            + "<UDN>uuid:tv-1</UDN><serviceList>"
            + "<service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType><controlURL>/rc</controlURL></service>"
            + "<service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>upnp/control/AVTransport1</controlURL></service>"
            + "</serviceList></device></root>";

    @Test
    public void findsTheAvTransportControlUrlRelativeToTheDescription() throws Exception {
        DlnaClient.Device device = DlnaClient.parseDescription("http://192.168.1.20:49152/desc/device.xml", DESCRIPTION);
        assertEquals("uuid:tv-1", device.id);
        assertEquals("客厅电视 & 乐播", device.name);
        assertEquals("Hisense E7K", device.model);
        assertEquals("http://192.168.1.20:49152/desc/upnp/control/AVTransport1", device.controlUrl);
    }

    @Test
    public void parsesNamespacedAndAttributedServiceElements() throws Exception {
        String namespacedXml = "<?xml version=\"1.0\"?><root xmlns:upnp=\"urn:schemas-upnp-org:device-1-0\"><device>"
                + "<upnp:friendlyName>小米电视</upnp:friendlyName><upnp:modelName>S65</upnp:modelName>"
                + "<upnp:UDN>uuid:tv-ns-1</upnp:UDN><upnp:serviceList>"
                + "<upnp:service id=\"rc\" enabled=\"true\">"
                + "<upnp:serviceType>urn:schemas-upnp-org:service:RenderingControl:1</upnp:serviceType>"
                + "<upnp:controlURL>/rc</upnp:controlURL></upnp:service>"
                + "<upnp:service id=\"avt\" xmlns:s=\"urn:schemas-upnp-org:service-1-0\">"
                + "<upnp:serviceType>urn:schemas-upnp-org:service:AVTransport:1</upnp:serviceType>"
                + "<upnp:controlURL>/ctl/avt</upnp:controlURL></upnp:service>"
                + "</upnp:serviceList></device></root>";
        DlnaClient.Device nsDevice = DlnaClient.parseDescription("http://192.168.1.30:49152/desc.xml", namespacedXml);
        assertEquals("uuid:tv-ns-1", nsDevice.id);
        assertEquals("小米电视", nsDevice.name);
        assertEquals("S65", nsDevice.model);
        assertEquals("http://192.168.1.30:49152/ctl/avt", nsDevice.controlUrl);

        String attributedXml = "<root><device><friendlyName>Attributed TV</friendlyName><UDN>uuid:tv-attr-1</UDN>"
                + "<serviceList><service type=\"av\" version=\"1\">"
                + "<serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>"
                + "<controlURL>/avtransport</controlURL></service></serviceList></device></root>";
        DlnaClient.Device attrDevice = DlnaClient.parseDescription("http://192.168.1.31:8080/desc.xml", attributedXml);
        assertEquals("uuid:tv-attr-1", attrDevice.id);
        assertEquals("http://192.168.1.31:8080/avtransport", attrDevice.controlUrl);

        String routerWithAttrs = "<root><device><friendlyName>Router</friendlyName><upnp:serviceList>"
                + "<upnp:service id=\"wan\"><upnp:serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</upnp:serviceType>"
                + "<upnp:controlURL>/wan</upnp:controlURL></upnp:service></upnp:serviceList></device></root>";
        assertNull(DlnaClient.parseDescription("http://192.168.1.1/desc.xml", routerWithAttrs));
    }

    @Test
    public void describesLocationsConcurrentlyPreservingOrderAndDedup() {
        List<String> locations = Arrays.asList(
                "http://192.168.1.10/1.xml",
                "http://192.168.1.11/2.xml",
                "http://192.168.1.12/3.xml",
                "http://192.168.1.13/dup.xml",
                "http://192.168.1.14/fail.xml"
        );
        long start = System.currentTimeMillis();
        List<DlnaClient.Device> devices = DlnaClient.describeLocations(locations, location -> {
            try {
                Thread.sleep(150);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return null;
            }
            if (location.endsWith("fail.xml")) throw new IOException("offline");
            if (location.endsWith("dup.xml")) return new DlnaClient.Device("id-2", "TV 2 dup", "", "http://192.168.1.13/ctl");
            if (location.endsWith("1.xml")) return new DlnaClient.Device("id-1", "TV 1", "", "http://192.168.1.10/ctl");
            if (location.endsWith("2.xml")) return new DlnaClient.Device("id-2", "TV 2", "", "http://192.168.1.11/ctl");
            return new DlnaClient.Device("id-3", "TV 3", "", "http://192.168.1.12/ctl");
        }, () -> false);
        long elapsed = System.currentTimeMillis() - start;
        assertEquals(3, devices.size());
        assertEquals("id-1", devices.get(0).id);
        assertEquals("id-2", devices.get(1).id);
        assertEquals("TV 2", devices.get(1).name);
        assertEquals("id-3", devices.get(2).id);
        assertTrue("expected parallel describe (< 550ms), got " + elapsed + "ms", elapsed < 550);
    }

    @Test
    public void describesLocationsStopsWhenCancelled() {
        AtomicBoolean cancelled = new AtomicBoolean(false);
        AtomicInteger calls = new AtomicInteger();
        List<DlnaClient.Device> devices = DlnaClient.describeLocations(
                Arrays.asList("http://192.168.1.10/1.xml", "http://192.168.1.11/2.xml"),
                location -> {
                    calls.incrementAndGet();
                    cancelled.set(true);
                    return new DlnaClient.Device("id-1", "TV 1", "", "http://192.168.1.10/ctl");
                },
                cancelled::get
        );
        assertEquals(Collections.emptyList(), devices);
        assertTrue(calls.get() >= 1);
    }

    @Test
    public void honoursUrlBaseAndSkipsDevicesWithoutAvTransport() throws Exception {
        String withBase = DESCRIPTION.replace("<device>", "<URLBase>http://192.168.1.20:8080/</URLBase><device>");
        assertEquals("http://192.168.1.20:8080/upnp/control/AVTransport1",
                DlnaClient.parseDescription("http://192.168.1.20:49152/desc.xml", withBase).controlUrl);
        String router = "<root><device><friendlyName>Router</friendlyName><serviceList><service>"
                + "<serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl</controlURL>"
                + "</service></serviceList></device></root>";
        assertNull(DlnaClient.parseDescription("http://192.168.1.1/desc.xml", router));
    }

    @Test
    public void escapesTheUrlAndTitleTwiceInsideTheMetadata() {
        String didl = DlnaClient.didl("http://cdn.example.com/a.m3u8?x=1&y=2", "第1集 <预告>");
        assertTrue(didl.contains("application/vnd.apple.mpegurl"));
        assertTrue(didl.contains("x=1&amp;y=2"));
        assertTrue(didl.contains("第1集 &lt;预告&gt;"));
        String envelope = DlnaClient.envelope("SetAVTransportURI", "<CurrentURIMetaData>" + DlnaClient.escape(didl) + "</CurrentURIMetaData>");
        assertTrue(envelope.contains("&lt;DIDL-Lite"));
        assertTrue(envelope.contains("x=1&amp;amp;y=2"));
        assertTrue(envelope.contains("SetAVTransportURI xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\""));
    }

    @Test
    public void formatsSeekTargetsAndReadsSsdpHeaders() {
        assertEquals("01:02:05", DlnaClient.clock(3725.4));
        assertEquals("00:00:00", DlnaClient.clock(-3));
        assertEquals("http://192.168.1.20:49152/desc.xml",
                DlnaClient.header("HTTP/1.1 200 OK\r\nCache-Control: max-age=1800\r\nLocation: http://192.168.1.20:49152/desc.xml\r\n\r\n", "LOCATION"));
        assertTrue(DlnaClient.searchMessage(DlnaClient.AV_TRANSPORT).startsWith("M-SEARCH * HTTP/1.1\r\n"));
    }

    @Test
    public void allowsOnlyPrivateLanIpv4Urls() throws Exception {
        assertTrue(DlnaClient.isAllowedLanUrl("http://192.168.1.5:49152/desc.xml"));
        assertTrue(DlnaClient.isAllowedLanUrl("http://10.0.10.2/upnp/control/AVTransport1"));
        assertTrue(DlnaClient.isAllowedLanUrl("https://172.16.0.9:8443/desc.xml"));

        assertFalse(DlnaClient.isAllowedLanUrl("http://127.0.0.1/desc.xml"));
        assertFalse(DlnaClient.isAllowedLanUrl("http://169.254.169.254/latest/meta-data/"));
        assertFalse(DlnaClient.isAllowedLanUrl("http://8.8.8.8/desc.xml"));
        assertFalse(DlnaClient.isAllowedLanUrl("http://224.0.0.1/desc.xml"));
        assertFalse(DlnaClient.isAllowedLanUrl("file:///etc/passwd"));
        assertFalse(DlnaClient.isAllowedLanUrl("ftp://192.168.1.1/desc.xml"));
        assertFalse(DlnaClient.isAllowedLanUrl(""));
        assertFalse(DlnaClient.isAllowedLanUrl(null));

        assertFalse(DlnaClient.isAllowedLanAddress(InetAddress.getByName("0.0.0.0")));
        assertFalse(DlnaClient.isAllowedLanAddress(InetAddress.getByName("172.15.255.255")));
        assertFalse(DlnaClient.isAllowedLanAddress(InetAddress.getByName("172.32.0.1")));
        assertFalse(DlnaClient.isAllowedLanAddress(InetAddress.getByName("::1")));
    }

    @Test
    public void candidateLocationUrl_validatesSyntaxWithoutBlockingDns() {
        assertTrue(DlnaClient.isCandidateLocationUrl("http://192.168.1.5:49152/desc.xml"));
        assertTrue(DlnaClient.isCandidateLocationUrl("https://10.0.10.2:8443/desc.xml"));
        // 含未解析域名仍只做轻量语法检查，不在 SSDP 接收循环中阻塞 DNS
        assertTrue(DlnaClient.isCandidateLocationUrl("http://unresolvable-slow-host.invalid:49152/desc.xml"));

        assertFalse(DlnaClient.isCandidateLocationUrl(null));
        assertFalse(DlnaClient.isCandidateLocationUrl(""));
        assertFalse(DlnaClient.isCandidateLocationUrl("   "));
        assertFalse(DlnaClient.isCandidateLocationUrl("file:///etc/passwd"));
        assertFalse(DlnaClient.isCandidateLocationUrl("ftp://192.168.1.5/desc.xml"));
        assertFalse(DlnaClient.isCandidateLocationUrl("javascript:alert(1)"));
        assertFalse(DlnaClient.isCandidateLocationUrl("http:///no-host"));
        assertFalse(DlnaClient.isCandidateLocationUrl("http://192.168.1.5/has space.xml"));
        assertFalse(DlnaClient.isCandidateLocationUrl("http://192.168.1.5/bad\r\nheader"));
        assertFalse(DlnaClient.isCandidateLocationUrl("http://192.168.1.5:99999/desc.xml"));
    }

    @Test
    public void describeLocations_enforcesLanCheckBeforeCallingDescriber() {
        AtomicInteger describedCalls = new AtomicInteger();
        List<String> mixed = Arrays.asList(
                "http://127.0.0.1:49152/local.xml",
                "http://8.8.8.8:80/public.xml",
                "http://169.254.169.254/latest/meta-data/",
                "file:///etc/passwd",
                "http://192.168.1.42:49152/tv.xml"
        );
        List<DlnaClient.Device> found = DlnaClient.describeLocations(mixed, location -> {
            describedCalls.incrementAndGet();
            assertEquals("http://192.168.1.42:49152/tv.xml", location);
            return new DlnaClient.Device("uuid:lan-tv", "LAN TV", "", "http://192.168.1.42:49152/ctl");
        }, () -> false);

        assertEquals(1, found.size());
        assertEquals("uuid:lan-tv", found.get(0).id);
        assertEquals(1, describedCalls.get());

        // 单个非局域网地址同样直接过滤，不调用 describer
        AtomicInteger singleCalls = new AtomicInteger();
        List<DlnaClient.Device> blockedSingle = DlnaClient.describeLocations(
                Collections.singletonList("http://8.8.8.8/desc.xml"),
                location -> {
                    singleCalls.incrementAndGet();
                    return new DlnaClient.Device("uuid:evil", "Evil", "", location);
                },
                () -> false
        );
        assertEquals(Collections.emptyList(), blockedSingle);
        assertEquals(0, singleCalls.get());
    }
}
