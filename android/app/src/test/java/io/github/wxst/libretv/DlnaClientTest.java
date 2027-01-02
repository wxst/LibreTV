package io.github.wxst.libretv;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.net.InetAddress;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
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

    @Test
    public void parseDescription_unescapesControlAndBaseRejectsEmptyAndNonLanControlUrl() throws Exception {
        String escapedUrls = "<?xml version=\"1.0\"?><root>"
                + "<URLBase>http://192.168.1.20:8080/upnp&amp;v=1/</URLBase>"
                + "<device><friendlyName>客厅&#x7535;&#35270; &#x1F4FA;</friendlyName><UDN>uuid:tv-esc</UDN>"
                + "<serviceList><service>"
                + "<serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>"
                + "<controlURL>ctl?a=1&amp;b=&#50;</controlURL>"
                + "</service></serviceList></device></root>";
        DlnaClient.Device device = DlnaClient.parseDescription("http://192.168.1.20:49152/desc.xml", escapedUrls);
        assertEquals("客厅电视 \uD83D\uDCFA", device.name);
        assertEquals("http://192.168.1.20:8080/upnp&v=1/ctl?a=1&b=2", device.controlUrl);

        // 空 controlURL 必须拒绝，不能退化为 location 本身
        String emptyControl = "<root><device><friendlyName>Broken TV</friendlyName><UDN>uuid:empty</UDN>"
                + "<serviceList><service>"
                + "<serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>"
                + "<controlURL>   </controlURL>"
                + "</service></serviceList></device></root>";
        assertNull(DlnaClient.parseDescription("http://192.168.1.20:49152/desc.xml", emptyControl));

        // 指向非局域网 controlURL 或 URLBase 的脏设备必须被拒绝
        String nonLanControl = "<root><device><friendlyName>Evil TV</friendlyName><UDN>uuid:evil</UDN>"
                + "<serviceList><service>"
                + "<serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>"
                + "<controlURL>http://127.0.0.1:8080/admin</controlURL>"
                + "</service></serviceList></device></root>";
        assertNull(DlnaClient.parseDescription("http://192.168.1.20:49152/desc.xml", nonLanControl));

        String nonLanBase = "<root><URLBase>http://169.254.169.254/latest/</URLBase><device>"
                + "<friendlyName>Meta TV</friendlyName><UDN>uuid:meta</UDN><serviceList><service>"
                + "<serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>"
                + "<controlURL>meta-data/</controlURL>"
                + "</service></serviceList></device></root>";
        assertNull(DlnaClient.parseDescription("http://192.168.1.20:49152/desc.xml", nonLanBase));
    }

    @Test
    public void unescape_decodesNamedAndNumericEntitiesWithoutDoubleUnescaping() {
        assertEquals("A & B <C> \"D\" 'E'", DlnaClient.unescape("A &#38; B &lt;C&gt; &#x22;D&#x22; &apos;E&apos;"));
        assertEquals("中文\uD83D\uDCFA", DlnaClient.unescape("&#20013;&#x6587;&#x1F4FA;"));
        assertEquals("$100\\path", DlnaClient.unescape("&#36;100&#92;path"));
        // 严禁二次反转义
        assertEquals("&#65;", DlnaClient.unescape("&amp;#65;"));
        assertEquals("&lt;tag&gt;", DlnaClient.unescape("&amp;lt;tag&amp;gt;"));
        // 非法码位（NUL / 代理码位 / 越界）保持原样不抛异常
        assertEquals("&#0;&#xD800;&#9999999;", DlnaClient.unescape("&#0;&#xD800;&#9999999;"));
    }

    @Test
    public void clock_handlesNonFiniteAndExtremeValuesSafely() {
        assertEquals("00:00:00", DlnaClient.clock(Double.NaN));
        assertEquals("00:00:00", DlnaClient.clock(Double.POSITIVE_INFINITY));
        assertEquals("00:00:00", DlnaClient.clock(Double.NEGATIVE_INFINITY));
        assertEquals("00:00:00", DlnaClient.clock(-10.5));
        assertEquals("99:59:59", DlnaClient.clock(1e20));
        assertEquals("00:01:30", DlnaClient.clock(90.0));
    }

    @Test
    public void pauseAndSeek_cancelPendingInitialSeekWhileRetainingRetry() throws Exception {
        DlnaClient.Device tv = new DlnaClient.Device("uuid:tv-seek", "TV", "", "http://192.168.1.20/ctl");

        // 1. play 后立刻 pause：挂起的初始 seek 必须取消
        List<String> pauseLog = new CopyOnWriteArrayList<>();
        DlnaClient pauseClient = new DlnaClient((dev, action, args, timeout) -> pauseLog.add(action + ":" + args), 80L);
        try {
            pauseClient.play(tv, "http://192.168.1.2/v.m3u8", "Ep1", 45.0);
            pauseClient.pause(tv);
            Thread.sleep(220L);
            assertEquals(Arrays.asList("SetAVTransportURI", "Play", "Pause"),
                    extractActions(pauseLog));
        } finally {
            pauseClient.close();
        }

        // 2. play 后立刻手动 seek(120)：初始 seek(45) 必须被取消，只发 00:02:00
        List<String> seekLog = new CopyOnWriteArrayList<>();
        DlnaClient seekClient = new DlnaClient((dev, action, args, timeout) -> seekLog.add(action + ":" + args), 80L);
        try {
            seekClient.play(tv, "http://192.168.1.2/v.m3u8", "Ep1", 45.0);
            seekClient.seek(tv, 120.0);
            Thread.sleep(220L);
            assertEquals(Arrays.asList("SetAVTransportURI", "Play", "Seek"), extractActions(seekLog));
            assertTrue(seekLog.get(2).contains("00:02:00"));
        } finally {
            seekClient.close();
        }

        // 3. 初始 seek 首次失败应自动重试成功（确认 sendSeek 不自取消）
        AtomicInteger seekAttempts = new AtomicInteger();
        CountDownLatch seekSucceeded = new CountDownLatch(1);
        DlnaClient retryClient = new DlnaClient((dev, action, args, timeout) -> {
            if ("Seek".equals(action)) {
                if (seekAttempts.incrementAndGet() == 1) {
                    throw new IOException("not ready yet");
                }
                seekSucceeded.countDown();
            }
        }, 30L);
        try {
            retryClient.play(tv, "http://192.168.1.2/v.m3u8", "Ep1", 65.0);
            assertTrue("initial seek should retry and succeed", seekSucceeded.await(2, TimeUnit.SECONDS));
            assertEquals(2, seekAttempts.get());
        } finally {
            retryClient.close();
        }
    }

    @Test
    public void sameDeviceStopAndPlay_serializePerDeviceAndSkipStaleStop() throws Exception {
        DlnaClient.Device tvA = new DlnaClient.Device("uuid:tv-a", "TV A", "", "http://192.168.1.20/ctl");
        DlnaClient.Device tvB = new DlnaClient.Device("uuid:tv-b", "TV B", "", "http://192.168.1.21/ctl");

        CountDownLatch stopStarted = new CountDownLatch(1);
        CountDownLatch releaseStop = new CountDownLatch(1);
        List<String> events = new CopyOnWriteArrayList<>();

        DlnaClient client = new DlnaClient((dev, action, args, timeout) -> {
            events.add(dev.id + ":" + action + ":start");
            if (dev.id.equals(tvA.id) && "Stop".equals(action)) {
                stopStarted.countDown();
                try {
                    releaseStop.await(3, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            events.add(dev.id + ":" + action + ":end");
        }, 50L);

        ExecutorService pool = Executors.newFixedThreadPool(3);
        try {
            Future<?> stopA = pool.submit(() -> {
                try {
                    client.stop(tvA);
                } catch (IOException ignored) {
                }
            });
            assertTrue(stopStarted.await(2, TimeUnit.SECONDS));

            // 同设备 play(tvA) 必须等正在发出的 stop(tvA) 结束，绝不会出现 Stop 晚于 Play 落盘
            Future<?> playA = pool.submit(() -> {
                try {
                    client.play(tvA, "http://192.168.1.2/v.m3u8", "Ep1", 0.0);
                } catch (IOException ignored) {
                }
            });
            // 不同设备 stop(tvB) 不被 tvA 的锁阻塞
            Future<?> stopB = pool.submit(() -> {
                try {
                    client.stop(tvB);
                } catch (IOException ignored) {
                }
            });
            stopB.get(2, TimeUnit.SECONDS);
            assertTrue(events.contains("uuid:tv-b:Stop:end"));

            releaseStop.countDown();
            stopA.get(2, TimeUnit.SECONDS);
            playA.get(2, TimeUnit.SECONDS);

            int stopEnd = events.indexOf("uuid:tv-a:Stop:end");
            int setUriStart = events.indexOf("uuid:tv-a:SetAVTransportURI:start");
            int playEnd = events.indexOf("uuid:tv-a:Play:end");
            assertTrue("Stop on tvA must finish before SetAVTransportURI starts: " + events,
                    stopEnd >= 0 && setUriStart > stopEnd && playEnd > setUriStart);
        } finally {
            releaseStop.countDown();
            pool.shutdownNow();
            client.close();
        }
    }

    @Test
    public void stopDispatchedDuringSetAvTransportUri_abortsPlayStepAndInitialSeek() throws Exception {
        DlnaClient.Device tv = new DlnaClient.Device("uuid:tv-slow", "Slow TV", "", "http://192.168.1.20/ctl");
        CountDownLatch setUriStarted = new CountDownLatch(1);
        CountDownLatch releaseSetUri = new CountDownLatch(1);
        List<String> actions = new CopyOnWriteArrayList<>();

        DlnaClient client = new DlnaClient((dev, action, args, timeout) -> {
            actions.add(action);
            if ("SetAVTransportURI".equals(action)) {
                setUriStarted.countDown();
                try {
                    releaseSetUri.await(3, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
        }, 30L);

        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            long playGen = client.beginControl(tv.id);
            Future<Boolean> playFuture = pool.submit(() -> client.play(tv, "http://192.168.1.2/v.m3u8", "Ep1", 90.0, playGen));
            assertTrue(setUriStarted.await(2, TimeUnit.SECONDS));

            // 模拟 MainActivity.dispatchControl 在派发 stopExecutor 前同步递增代次
            long stopGen = client.beginControl(tv.id);
            Future<Boolean> stopFuture = pool.submit(() -> client.stop(tv, stopGen));

            releaseSetUri.countDown();
            assertFalse("superseded play should return false", playFuture.get(2, TimeUnit.SECONDS));
            assertTrue("latest stop should complete", stopFuture.get(2, TimeUnit.SECONDS));

            Thread.sleep(120L);
            assertEquals(Arrays.asList("SetAVTransportURI", "Stop"), actions);
        } finally {
            releaseSetUri.countDown();
            pool.shutdownNow();
            client.close();
        }
    }

    @Test
    public void staleQueuedControl_skippedWhenSupersededAtDispatchTime() throws Exception {
        DlnaClient.Device tv = new DlnaClient.Device("uuid:tv-order", "TV", "", "http://192.168.1.20/ctl");
        List<String> actions = new CopyOnWriteArrayList<>();
        DlnaClient client = new DlnaClient((dev, action, args, timeout) -> actions.add(action), 30L);
        try {
            long staleStopGen = client.beginControl(tv.id);
            long latestPlayGen = client.beginControl(tv.id);

            // 旧 stop 晚于新 play 调度，必须直接跳过
            assertFalse(client.stop(tv, staleStopGen));
            assertTrue(client.play(tv, "http://192.168.1.2/v.m3u8", "Ep1", 0.0, latestPlayGen));
            assertEquals(Arrays.asList("SetAVTransportURI", "Play"), actions);
        } finally {
            client.close();
        }
    }

    @Test
    public void crossDeviceStopTvA_doesNotDropTvBInitialSeek() throws Exception {
        DlnaClient.Device tvA = new DlnaClient.Device("uuid:tv-a", "TV A", "", "http://192.168.1.20/ctl");
        DlnaClient.Device tvB = new DlnaClient.Device("uuid:tv-b", "TV B", "", "http://192.168.1.21/ctl");

        // 窗口 1：play(tvB, 90s) 正在执行 SetAVTransportURI I/O 时并发 stop(tvA)
        CountDownLatch tvBSetUriStarted = new CountDownLatch(1);
        CountDownLatch releaseTvBSetUri = new CountDownLatch(1);
        CountDownLatch tvBSeekSent = new CountDownLatch(1);
        List<String> events = new CopyOnWriteArrayList<>();

        DlnaClient client = new DlnaClient((dev, action, args, timeout) -> {
            events.add(dev.id + ":" + action + ":" + args);
            if (dev.id.equals(tvB.id) && "SetAVTransportURI".equals(action)) {
                tvBSetUriStarted.countDown();
                try {
                    releaseTvBSetUri.await(3, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            if (dev.id.equals(tvB.id) && "Seek".equals(action)) {
                tvBSeekSent.countDown();
            }
        }, 40L);

        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            Future<?> playB = pool.submit(() -> {
                try {
                    client.play(tvB, "http://192.168.1.2/v.m3u8", "Ep1", 90.0);
                } catch (IOException ignored) {
                }
            });
            assertTrue(tvBSetUriStarted.await(2, TimeUnit.SECONDS));

            // 切设备时 stop(tvA) 在 tvB 的 SetAVTransportURI 期间完成
            client.stop(tvA);
            releaseTvBSetUri.countDown();
            playB.get(2, TimeUnit.SECONDS);

            // 窗口 2：tvB 初始 seek 已挂起等待定时触发期间，再次 stop(tvA) 也不得取消 tvB 的跳转
            client.stop(tvA);

            assertTrue("tvB initial seek must still fire despite concurrent stop(tvA): " + events,
                    tvBSeekSent.await(2, TimeUnit.SECONDS));
            boolean foundSeek90 = false;
            for (String e : events) {
                if (e.startsWith("uuid:tv-b:Seek:") && e.contains("00:01:30")) {
                    foundSeek90 = true;
                    break;
                }
            }
            assertTrue("expected tvB Seek to 00:01:30, got " + events, foundSeek90);
        } finally {
            releaseTvBSetUri.countDown();
            pool.shutdownNow();
            client.close();
        }
    }

    @Test
    public void sameDeviceSeekDuringInFlightPlay_cancelsPlayInitialSeek() throws Exception {
        DlnaClient.Device tv = new DlnaClient.Device("uuid:tv-same", "TV", "", "http://192.168.1.20/ctl");
        CountDownLatch playStepStarted = new CountDownLatch(1);
        CountDownLatch releasePlayStep = new CountDownLatch(1);
        List<String> log = new CopyOnWriteArrayList<>();

        DlnaClient client = new DlnaClient((dev, action, args, timeout) -> {
            log.add(action + ":" + args);
            if ("Play".equals(action)) {
                playStepStarted.countDown();
                try {
                    releasePlayStep.await(3, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
        }, 40L);

        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            Future<?> playFuture = pool.submit(() -> {
                try {
                    client.play(tv, "http://192.168.1.2/v.m3u8", "Ep1", 45.0);
                } catch (IOException ignored) {
                }
            });
            assertTrue(playStepStarted.await(2, TimeUnit.SECONDS));

            // 同设备手动 seek(180) 在 Play 尚未结束时到来，应取消 45s 初始跳转
            Future<?> seekFuture = pool.submit(() -> {
                try {
                    client.seek(tv, 180.0);
                } catch (IOException ignored) {
                }
            });
            Thread.sleep(20L);
            releasePlayStep.countDown();
            playFuture.get(2, TimeUnit.SECONDS);
            seekFuture.get(2, TimeUnit.SECONDS);
            Thread.sleep(150L);

            assertEquals(Arrays.asList("SetAVTransportURI", "Play", "Seek"), extractActions(log));
            assertTrue("expected only manual 00:03:00 seek, got " + log, log.get(2).contains("00:03:00"));
        } finally {
            releasePlayStep.countDown();
            pool.shutdownNow();
            client.close();
        }
    }

    private static List<String> extractActions(List<String> log) {
        List<String> actions = new ArrayList<>(log.size());
        for (String entry : log) {
            int idx = entry.indexOf(':');
            actions.add(idx >= 0 ? entry.substring(0, idx) : entry);
        }
        return actions;
    }
}
