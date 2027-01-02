package io.github.wxst.libretv;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.MulticastSocket;
import java.net.NetworkInterface;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 最小的 DLNA / UPnP 投屏客户端：用 SSDP 组播在局域网里找到支持 AVTransport 的电视（媒体渲染器），
 * 再用 SOAP 让它播放一个视频地址。电视自己去拉流，手机只负责遥控。
 * 只用 java.net，不依赖 Android 类，方便在电脑上的 JVM 里测试。
 */
public final class DlnaClient {
    public static final String AV_TRANSPORT = "urn:schemas-upnp-org:service:AVTransport:1";
    private static final String SSDP_ADDRESS = "239.255.255.250";
    private static final int SSDP_PORT = 1900;
    private static final int HTTP_TIMEOUT_MS = 4000;
    private static final int STOP_HTTP_TIMEOUT_MS = 2000;
    private static final int DESCRIBE_CONCURRENCY = 4;
    private static final int MAX_DISCOVER_LOCATIONS = 64;
    private static final int MAX_HTTP_RESPONSE_BYTES = 1024 * 1024;
    private static final int INITIAL_SEEK_DELAY_MS = 1500;
    private static final int INITIAL_SEEK_MAX_ATTEMPTS = 4;
    private static final long MAX_CLOCK_SECONDS = 99L * 3600L + 59L * 60L + 59L;
    private static final Pattern XML_ENTITY = Pattern.compile("&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|(lt|gt|quot|apos|amp));");

    interface SoapSender {
        void send(Device device, String action, String arguments, int timeoutMs) throws IOException;
    }

    /** 局域网里找到的一台可投屏设备。 */
    public static final class Device {
        public final String id;
        public final String name;
        public final String model;
        public final String controlUrl;

        Device(String id, String name, String model, String controlUrl) {
            this.id = id;
            this.name = name;
            this.model = model;
            this.controlUrl = controlUrl;
        }
    }

    private final Map<String, Device> devices = new LinkedHashMap<>();
    private final ScheduledExecutorService seekScheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread thread = new Thread(r, "libretv-dlna-seek");
        thread.setDaemon(true);
        return thread;
    });
    private final Object seekLock = new Object();
    private final Map<String, ScheduledFuture<?>> pendingSeeks = new HashMap<>();
    private volatile boolean closed;
    private final Object transportLock = new Object();
    private final Map<String, Long> deviceGenerations = new HashMap<>();
    private final ConcurrentHashMap<String, Object> deviceLocks = new ConcurrentHashMap<>();
    private final SoapSender soapSender;
    private final long initialSeekDelayMs;

    public DlnaClient() {
        this.soapSender = this::soapHttp;
        this.initialSeekDelayMs = INITIAL_SEEK_DELAY_MS;
    }

    DlnaClient(SoapSender soapSender, long initialSeekDelayMs) {
        this.soapSender = soapSender == null ? this::soapHttp : soapSender;
        this.initialSeekDelayMs = Math.max(1L, initialSeekDelayMs);
    }

    private static String deviceKey(String deviceId) {
        return deviceId == null ? "" : deviceId;
    }

    private Object lockFor(String deviceId) {
        return deviceLocks.computeIfAbsent(deviceKey(deviceId), k -> new Object());
    }

    public synchronized Device find(String id) {
        return devices.get(id);
    }

    /** 取消挂起的初始跳转重试并关闭定时器。 */
    public void close() {
        synchronized (seekLock) {
            closed = true;
            for (ScheduledFuture<?> future : pendingSeeks.values()) {
                if (future != null) future.cancel(false);
            }
            pendingSeeks.clear();
        }
        seekScheduler.shutdownNow();
    }

    private long nextDeviceGeneration(String deviceId) {
        String key = deviceKey(deviceId);
        synchronized (transportLock) {
            long next = deviceGenerations.getOrDefault(key, 0L) + 1L;
            deviceGenerations.put(key, next);
            return next;
        }
    }

    private long currentDeviceGeneration(String deviceId) {
        String key = deviceKey(deviceId);
        synchronized (transportLock) {
            return deviceGenerations.getOrDefault(key, 0L);
        }
    }

    /**
     * 在派发遥控指令前同步递增单设备代次并取消该设备挂起的初始跳转，
     * 确保并发 stop 能立刻中止在途 play 的 Play 阶段且不影响其他设备的待执行跳转。
     */
    long beginControl(String deviceId) {
        String key = deviceKey(deviceId);
        long next = nextDeviceGeneration(key);
        cancelPendingSeek(key);
        return next;
    }

    private void cancelPendingSeek(String deviceId) {
        String key = deviceKey(deviceId);
        synchronized (seekLock) {
            ScheduledFuture<?> future = pendingSeeks.remove(key);
            if (future != null) {
                future.cancel(false);
            }
        }
    }

    private void scheduleInitialSeek(Device device, double startSeconds, long deviceGeneration, int attempt) {
        String deviceId = deviceKey(device.id);
        synchronized (seekLock) {
            if (closed
                    || deviceGeneration != currentDeviceGeneration(deviceId)
                    || seekScheduler.isShutdown()) {
                return;
            }
            if (attempt >= INITIAL_SEEK_MAX_ATTEMPTS) {
                pendingSeeks.remove(deviceId);
                return;
            }
            ScheduledFuture<?> previous = pendingSeeks.remove(deviceId);
            if (previous != null) {
                previous.cancel(false);
            }
            final ScheduledFuture<?>[] scheduledRef = new ScheduledFuture<?>[1];
            try {
                ScheduledFuture<?> future = seekScheduler.schedule(() -> {
                    synchronized (seekLock) {
                        if (pendingSeeks.get(deviceId) == scheduledRef[0]) {
                            pendingSeeks.remove(deviceId);
                        }
                        if (closed || deviceGeneration != currentDeviceGeneration(deviceId)) {
                            return;
                        }
                    }
                    try {
                        synchronized (lockFor(deviceId)) {
                            if (closed || deviceGeneration != currentDeviceGeneration(deviceId)) {
                                return;
                            }
                            sendSeek(device, startSeconds);
                        }
                    } catch (IOException ignored) {
                        scheduleInitialSeek(device, startSeconds, deviceGeneration, attempt + 1);
                    }
                }, initialSeekDelayMs, TimeUnit.MILLISECONDS);
                scheduledRef[0] = future;
                pendingSeeks.put(deviceId, future);
            } catch (RejectedExecutionException ignored) {
                pendingSeeks.remove(deviceId);
            }
        }
    }

    /**
     * 发出 M-SEARCH 并在 timeoutMs 内收集应答，返回去重后的设备（按发现顺序）。
     * 搜索两种目标：直接带 AVTransport 服务的，以及只声明为 MediaRenderer 的。
     */
    public List<Device> search(int timeoutMs) throws IOException {
        return search(timeoutMs, () -> false);
    }

    /** 可取消的 SSDP 搜索：新搜索开始或页面销毁时可提前退出并停止并发抓取。 */
    public List<Device> search(int timeoutMs, BooleanSupplier cancelled) throws IOException {
        BooleanSupplier isCancelled = cancelled == null ? () -> false : cancelled;
        Set<String> locations = new LinkedHashSet<>();
        try (MulticastSocket socket = new MulticastSocket()) {
            socket.setTimeToLive(4);
            socket.setSoTimeout(400);
            InetAddress group = InetAddress.getByName(SSDP_ADDRESS);
            String[] targets = {AV_TRANSPORT, "urn:schemas-upnp-org:device:MediaRenderer:1"};
            long deadline = System.currentTimeMillis() + timeoutMs;
            int round = 0;
            byte[] buffer = new byte[4096];
            while (System.currentTimeMillis() < deadline) {
                if (isCancelled.getAsBoolean() || Thread.currentThread().isInterrupted()) {
                    return Collections.emptyList();
                }
                // 组播包可能丢失：开头和中途各发一轮
                if (round == 0 || (round == 1 && System.currentTimeMillis() > deadline - timeoutMs / 2)) {
                    sendSearch(socket, group, targets);
                    round++;
                }
                DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
                try {
                    socket.receive(packet);
                } catch (SocketTimeoutException ignored) {
                    continue;
                }
                String location = header(new String(packet.getData(), 0, packet.getLength(), StandardCharsets.UTF_8), "LOCATION");
                if (location != null && locations.size() < MAX_DISCOVER_LOCATIONS) {
                    String trimmed = location.trim();
                    if (isCandidateLocationUrl(trimmed)) locations.add(trimmed);
                }
            }
        }

        if (isCancelled.getAsBoolean() || Thread.currentThread().isInterrupted()) {
            return Collections.emptyList();
        }
        List<Device> found = describeLocations(new ArrayList<>(locations), this::describe, isCancelled);
        if (isCancelled.getAsBoolean() || Thread.currentThread().isInterrupted()) {
            return Collections.emptyList();
        }
        synchronized (this) {
            for (Device device : found) devices.put(device.id, device);
        }
        return found;
    }

    interface Describer {
        Device describe(String location) throws IOException;
    }

    static List<Device> describeLocations(List<String> locations, Describer describer, BooleanSupplier cancelled) {
        BooleanSupplier isCancelled = cancelled == null ? () -> false : cancelled;
        if (locations == null || locations.isEmpty() || isCancelled.getAsBoolean()) {
            return Collections.emptyList();
        }
        List<Device> found = new ArrayList<>();
        if (locations.size() == 1) {
            String single = locations.get(0);
            if (!isAllowedLanUrl(single)) {
                return found;
            }
            try {
                Device device = describer.describe(single);
                if (device != null && !isCancelled.getAsBoolean()) found.add(device);
            } catch (IOException ignored) {
                // 有的设备描述地址打不开（不是电视、已离线），跳过
            }
            return found;
        }
        int poolSize = Math.min(DESCRIBE_CONCURRENCY, locations.size());
        ExecutorService pool = Executors.newFixedThreadPool(poolSize, r -> {
            Thread thread = new Thread(r, "libretv-dlna-describe");
            thread.setDaemon(true);
            return thread;
        });
        try {
            List<Future<Device>> futures = new ArrayList<>(locations.size());
            for (String location : locations) {
                futures.add(pool.submit(() -> {
                    if (isCancelled.getAsBoolean() || Thread.currentThread().isInterrupted()) {
                        return null;
                    }
                    if (!isAllowedLanUrl(location)) {
                        return null;
                    }
                    try {
                        return describer.describe(location);
                    } catch (IOException ignored) {
                        // 有的设备描述地址打不开（不是电视、已离线），跳过
                        return null;
                    }
                }));
            }
            for (Future<Device> future : futures) {
                if (isCancelled.getAsBoolean() || Thread.currentThread().isInterrupted()) {
                    return Collections.emptyList();
                }
                try {
                    Device device = future.get();
                    if (device != null && found.stream().noneMatch(d -> d.id.equals(device.id))) {
                        found.add(device);
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return Collections.emptyList();
                } catch (ExecutionException ignored) {
                }
            }
        } finally {
            pool.shutdownNow();
        }
        return isCancelled.getAsBoolean() ? Collections.emptyList() : found;
    }

    /**
     * 从每个可用的局域网网卡（Wi-Fi、有线）各发一遍 M-SEARCH：只用系统默认网卡时，
     * 有的手机会把组播发到移动数据或 VPN 上，同一 Wi-Fi 里的电视就收不到。
     */
    private static void sendSearch(MulticastSocket socket, InetAddress group, String[] targets) throws IOException {
        List<NetworkInterface> interfaces = lanInterfaces();
        boolean sent = false;
        for (NetworkInterface network : interfaces) {
            try {
                socket.setNetworkInterface(network);
                for (String target : targets) send(socket, group, target);
                sent = true;
            } catch (IOException ignored) {
                // 这块网卡发不出去（未连接、没有组播路由），试下一块
            }
        }
        if (!sent) {
            for (String target : targets) send(socket, group, target);
        }
    }

    private static void send(MulticastSocket socket, InetAddress group, String target) throws IOException {
        byte[] message = searchMessage(target).getBytes(StandardCharsets.UTF_8);
        socket.send(new DatagramPacket(message, message.length, group, SSDP_PORT));
    }

    static List<NetworkInterface> lanInterfaces() {
        List<NetworkInterface> result = new ArrayList<>();
        try {
            for (NetworkInterface network : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!network.isUp() || network.isLoopback() || !network.supportsMulticast() || network.isVirtual()) continue;
                String name = network.getName().toLowerCase(Locale.ROOT);
                // 移动数据、VPN 隧道上没有电视
                if (name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("tun") || name.startsWith("ppp")) continue;
                for (InetAddress address : Collections.list(network.getInetAddresses())) {
                    if (address instanceof Inet4Address && !address.isLoopbackAddress()) {
                        result.add(network);
                        break;
                    }
                }
            }
        } catch (IOException ignored) {
        }
        return result;
    }

    static String searchMessage(String target) {
        return "M-SEARCH * HTTP/1.1\r\n"
                + "HOST: " + SSDP_ADDRESS + ":" + SSDP_PORT + "\r\n"
                + "MAN: \"ssdp:discover\"\r\n"
                + "MX: 2\r\n"
                + "ST: " + target + "\r\n"
                + "USER-AGENT: Android/1 UPnP/1.1 LibreTV/1.0\r\n\r\n";
    }

    static String header(String response, String name) {
        for (String line : response.split("\r?\n")) {
            int colon = line.indexOf(':');
            if (colon > 0 && line.substring(0, colon).trim().equalsIgnoreCase(name)) {
                return line.substring(colon + 1).trim();
            }
        }
        return null;
    }

    /** 读取设备描述，找出 AVTransport 服务的控制地址；没有这个服务的设备（路由器、音箱的其他服务）返回 null。 */
    public Device describe(String location) throws IOException {
        String xml = httpGet(location);
        return parseDescription(location, xml);
    }

    static Device parseDescription(String location, String xml) throws IOException {
        if (location == null || xml == null) return null;
        String controlPath = null;
        Matcher services = Pattern.compile("<(?:\\w+:)?service(?:\\s[^>]*)?>(.*?)</(?:\\w+:)?service>", Pattern.DOTALL | Pattern.CASE_INSENSITIVE).matcher(xml);
        while (services.find()) {
            String block = services.group(1);
            String type = tag(block, "serviceType");
            if (type != null && type.contains(":service:AVTransport:")) {
                String rawControl = tag(block, "controlURL");
                String candidate = rawControl == null ? "" : unescape(rawControl).trim();
                if (!candidate.isEmpty()) {
                    controlPath = candidate;
                    break;
                }
            }
        }
        if (controlPath == null || controlPath.isEmpty()) return null;
        String rawBase = tag(xml, "URLBase");
        String base = rawBase != null ? unescape(rawBase).trim() : "";
        URL baseUrl = new URL(!base.isEmpty() ? base : location);
        String controlUrl = new URL(baseUrl, controlPath).toString();
        if (!isAllowedLanUrl(controlUrl)) return null;
        String udn = tag(xml, "UDN");
        String name = tag(xml, "friendlyName");
        String model = tag(xml, "modelName");
        String manufacturer = tag(xml, "manufacturer");
        String id = udn != null && !udn.isEmpty() ? unescape(udn) : controlUrl;
        String label = name != null && !name.isEmpty() ? unescape(name) : new URL(location).getHost();
        String detail = joinNonEmpty(manufacturer, model);
        return new Device(id, label, detail, controlUrl);
    }

    private static String joinNonEmpty(String a, String b) {
        StringBuilder out = new StringBuilder();
        for (String part : new String[]{a, b}) {
            if (part == null || part.trim().isEmpty()) continue;
            if (out.length() > 0) out.append(' ');
            out.append(unescape(part.trim()));
        }
        return out.toString();
    }

    static String tag(String xml, String name) {
        Matcher matcher = Pattern.compile("<(?:\\w+:)?" + name + "(?:\\s[^>]*)?>(.*?)</(?:\\w+:)?" + name + ">",
                Pattern.DOTALL | Pattern.CASE_INSENSITIVE).matcher(xml);
        return matcher.find() ? matcher.group(1).trim() : null;
    }

    // ---- 遥控 ----

    /** 让电视播放 url；startSeconds 大于 0 时在开始播放后异步重试跳转，避免阻塞控制线程。 */
    public void play(Device device, String url, String title, double startSeconds) throws IOException {
        play(device, url, title, startSeconds, beginControl(device.id));
    }

    boolean play(Device device, String url, String title, double startSeconds, long generation) throws IOException {
        String deviceId = deviceKey(device.id);
        String metadata = didl(url, title);
        synchronized (lockFor(deviceId)) {
            if (generation != currentDeviceGeneration(deviceId)) return false;
            soap(device, "SetAVTransportURI",
                    "<InstanceID>0</InstanceID><CurrentURI>" + escape(url) + "</CurrentURI>"
                            + "<CurrentURIMetaData>" + escape(metadata) + "</CurrentURIMetaData>");
            if (generation != currentDeviceGeneration(deviceId)) return false;
            soap(device, "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>");
            if (generation != currentDeviceGeneration(deviceId)) return false;
            if (Double.isFinite(startSeconds) && startSeconds > 5) {
                // 电视开始缓冲后才接受跳转，后台异步重试，不阻塞 pause/stop/discover
                scheduleInitialSeek(device, startSeconds, generation, 0);
            }
            return true;
        }
    }

    public void pause(Device device) throws IOException {
        pause(device, beginControl(device.id));
    }

    boolean pause(Device device, long generation) throws IOException {
        String deviceId = deviceKey(device.id);
        synchronized (lockFor(deviceId)) {
            if (generation != currentDeviceGeneration(deviceId)) return false;
            cancelPendingSeek(deviceId);
            soap(device, "Pause", "<InstanceID>0</InstanceID>");
            return true;
        }
    }

    public void resume(Device device) throws IOException {
        resume(device, beginControl(device.id));
    }

    boolean resume(Device device, long generation) throws IOException {
        String deviceId = deviceKey(device.id);
        synchronized (lockFor(deviceId)) {
            if (generation != currentDeviceGeneration(deviceId)) return false;
            soap(device, "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>");
            return true;
        }
    }

    public void stop(Device device) throws IOException {
        stop(device, beginControl(device.id));
    }

    boolean stop(Device device, long generation) throws IOException {
        String deviceId = deviceKey(device.id);
        synchronized (lockFor(deviceId)) {
            if (generation != currentDeviceGeneration(deviceId)) return false;
            cancelPendingSeek(deviceId);
            soap(device, "Stop", "<InstanceID>0</InstanceID>", STOP_HTTP_TIMEOUT_MS);
            return true;
        }
    }

    public void seek(Device device, double seconds) throws IOException {
        seek(device, seconds, beginControl(device.id));
    }

    boolean seek(Device device, double seconds, long generation) throws IOException {
        String deviceId = deviceKey(device.id);
        synchronized (lockFor(deviceId)) {
            if (generation != currentDeviceGeneration(deviceId)) return false;
            cancelPendingSeek(deviceId);
            sendSeek(device, seconds);
            return true;
        }
    }

    private void sendSeek(Device device, double seconds) throws IOException {
        soap(device, "Seek", "<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>" + clock(seconds) + "</Target>");
    }

    static String clock(double seconds) {
        if (!Double.isFinite(seconds) || seconds <= 0) {
            return "00:00:00";
        }
        long total = Math.round(Math.min(seconds, (double) MAX_CLOCK_SECONDS));
        return String.format(Locale.ROOT, "%02d:%02d:%02d", total / 3600, (total % 3600) / 60, total % 60);
    }

    static String didl(String url, String title) {
        String mime = url.toLowerCase(Locale.ROOT).contains(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4";
        return "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" "
                + "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">"
                + "<item id=\"0\" parentID=\"-1\" restricted=\"1\">"
                + "<dc:title>" + escape(title == null || title.isEmpty() ? "LibreTV" : title) + "</dc:title>"
                + "<upnp:class>object.item.videoItem</upnp:class>"
                + "<res protocolInfo=\"http-get:*:" + mime + ":*\">" + escape(url) + "</res>"
                + "</item></DIDL-Lite>";
    }

    static String envelope(String action, String arguments) {
        return "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
                + "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" "
                + "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body>"
                + "<u:" + action + " xmlns:u=\"" + AV_TRANSPORT + "\">" + arguments + "</u:" + action + ">"
                + "</s:Body></s:Envelope>";
    }

    /** 仅允许 RFC1918 私网 IPv4 地址（10/8、172.16/12、192.168/16），拒绝回环、链路本地、组播、公网与 IPv6。 */
    static boolean isAllowedLanAddress(InetAddress address) {
        if (!(address instanceof Inet4Address)) return false;
        byte[] octets = address.getAddress();
        int first = octets[0] & 0xFF;
        int second = octets[1] & 0xFF;
        if (first == 10) return true;
        if (first == 172 && second >= 16 && second <= 31) return true;
        return first == 192 && second == 168;
    }

    /**
     * 轻量 SSDP LOCATION 语法与协议校验（不触发 DNS 解析，避免慢域名阻塞 4s SSDP 接收循环）。
     */
    static boolean isCandidateLocationUrl(String rawUrl) {
        if (rawUrl == null) return false;
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty()) return false;
        for (int i = 0; i < trimmed.length(); i++) {
            char ch = trimmed.charAt(i);
            if (ch <= 0x20 || ch == 0x7f || Character.isISOControl(ch)) return false;
        }
        try {
            URL url = new URL(trimmed);
            String protocol = url.getProtocol() == null ? "" : url.getProtocol().toLowerCase(Locale.ROOT);
            if (!"http".equals(protocol) && !"https".equals(protocol)) return false;
            String host = url.getHost();
            if (host == null || host.isEmpty()) return false;
            int port = url.getPort();
            return port == -1 || (port >= 1 && port <= 65535);
        } catch (IOException e) {
            return false;
        }
    }

    /** 校验 URL 为 http/https 且其解析出的全部地址均为私网 IPv4。 */
    static boolean isAllowedLanUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        try {
            URL url = new URL(rawUrl.trim());
            String protocol = url.getProtocol() == null ? "" : url.getProtocol().toLowerCase(Locale.ROOT);
            if (!"http".equals(protocol) && !"https".equals(protocol)) return false;
            String host = url.getHost();
            if (host == null || host.isEmpty()) return false;
            InetAddress[] addresses = InetAddress.getAllByName(host);
            if (addresses.length == 0) return false;
            for (InetAddress address : addresses) {
                if (!isAllowedLanAddress(address)) return false;
            }
            return true;
        } catch (IOException | SecurityException e) {
            return false;
        }
    }

    private void soap(Device device, String action, String arguments) throws IOException {
        soap(device, action, arguments, HTTP_TIMEOUT_MS);
    }

    private void soap(Device device, String action, String arguments, int timeoutMs) throws IOException {
        soapSender.send(device, action, arguments, timeoutMs);
    }

    private void soapHttp(Device device, String action, String arguments, int timeoutMs) throws IOException {
        if (!isAllowedLanUrl(device.controlUrl)) {
            throw new IOException("拒绝访问非局域网 DLNA 控制地址");
        }
        byte[] body = envelope(action, arguments).getBytes(StandardCharsets.UTF_8);
        HttpURLConnection connection = (HttpURLConnection) new URL(device.controlUrl).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(timeoutMs);
            connection.setReadTimeout(timeoutMs);
            connection.setDoOutput(true);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"");
            connection.setRequestProperty("SOAPACTION", "\"" + AV_TRANSPORT + "#" + action + "\"");
            connection.setFixedLengthStreamingMode(body.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(body);
            }
            int status = connection.getResponseCode();
            if (status >= 300) {
                String detail = "";
                try (InputStream error = connection.getErrorStream()) {
                    if (error != null) detail = tag(readAll(error), "errorDescription");
                } catch (IOException ignored) {
                }
                throw new IOException(action + " 失败（HTTP " + status + (detail != null && !detail.isEmpty() ? "，" + detail : "") + "）");
            }
            try (InputStream in = connection.getInputStream()) {
                readAll(in);
            }
        } finally {
            connection.disconnect();
        }
    }

    private static String httpGet(String url) throws IOException {
        if (!isAllowedLanUrl(url)) {
            throw new IOException("拒绝访问非局域网 DLNA 描述地址");
        }
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(HTTP_TIMEOUT_MS);
            connection.setReadTimeout(HTTP_TIMEOUT_MS);
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                throw new IOException("HTTP " + status);
            }
            try (InputStream in = connection.getInputStream()) {
                return readAll(in);
            }
        } finally {
            connection.disconnect();
        }
    }

    private static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int total = 0;
        int read;
        while ((read = in.read(buffer)) != -1) {
            total += read;
            if (total > MAX_HTTP_RESPONSE_BYTES) {
                throw new IOException("响应过大");
            }
            out.write(buffer, 0, read);
        }
        return out.toString("UTF-8");
    }

    static String escape(String value) {
        return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;").replace("'", "&apos;");
    }

    static String unescape(String value) {
        if (value == null || value.indexOf('&') < 0) return value;
        Matcher matcher = XML_ENTITY.matcher(value);
        StringBuffer out = new StringBuffer(value.length());
        while (matcher.find()) {
            String replacement = null;
            String hex = matcher.group(1);
            String dec = matcher.group(2);
            String named = matcher.group(3);
            if (hex != null) {
                replacement = decodeCodePoint(hex, 16);
            } else if (dec != null) {
                replacement = decodeCodePoint(dec, 10);
            } else if (named != null) {
                switch (named) {
                    case "lt": replacement = "<"; break;
                    case "gt": replacement = ">"; break;
                    case "quot": replacement = "\""; break;
                    case "apos": replacement = "'"; break;
                    case "amp": replacement = "&"; break;
                    default: break;
                }
            }
            matcher.appendReplacement(out, Matcher.quoteReplacement(replacement != null ? replacement : matcher.group(0)));
        }
        matcher.appendTail(out);
        return out.toString();
    }

    private static String decodeCodePoint(String digits, int radix) {
        try {
            int cp = Integer.parseInt(digits, radix);
            if (cp == 0x09 || cp == 0x0A || cp == 0x0D
                    || (cp >= 0x20 && cp <= 0xD7FF)
                    || (cp >= 0xE000 && cp <= 0xFFFD)
                    || (cp >= 0x10000 && cp <= 0x10FFFF)) {
                return new String(Character.toChars(cp));
            }
        } catch (IllegalArgumentException ignored) {
        }
        return null;
    }
}
