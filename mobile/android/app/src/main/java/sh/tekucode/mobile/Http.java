package sh.tekucode.mobile;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * Plain HTTP for the pieces that do not need a DPoP proof: the usage endpoint
 * (it is signed, but through Freecode), page fetches for the browser, and MCP
 * servers, which are ordinary JSON-RPC over HTTP.
 *
 * Every call is bounded: a fixed connect timeout, a read timeout, and a cap on
 * how many bytes a response may return before it is refused rather than buffered.
 */
public final class Http {
    private Http() {}

    public static final class Result {
        public final int status;
        public final String body;
        public final String contentType;
        public final Map<String, String> headers;

        Result(int status, String body, String contentType, Map<String, String> headers) {
            this.status = status;
            this.body = body;
            this.contentType = contentType;
            this.headers = headers;
        }

        public boolean ok() {
            return status >= 200 && status < 300;
        }

        public JSONObject json() {
            try {
                return new JSONObject(body);
            } catch (Exception error) {
                return new JSONObject();
            }
        }
    }

    public static Result request(String method, String url, String body, Map<String, String> headers,
                                 int readTimeoutMs, int maxBytes) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(readTimeoutMs);
        connection.setInstanceFollowRedirects(true);
        connection.setRequestProperty("user-agent", "TekuCode/" + Freecode.VERSION + " (Android)");
        if (headers != null) {
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                connection.setRequestProperty(entry.getKey(), entry.getValue());
            }
        }
        if (body != null) {
            connection.setDoOutput(true);
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(bytes);
            }
        }

        int status = connection.getResponseCode();
        InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
        String text = read(stream, maxBytes);
        Map<String, String> responseHeaders = new java.util.HashMap<>();
        for (Map.Entry<String, java.util.List<String>> entry : connection.getHeaderFields().entrySet()) {
            if (entry.getKey() != null && entry.getValue() != null && !entry.getValue().isEmpty()) {
                responseHeaders.put(entry.getKey().toLowerCase(java.util.Locale.US), entry.getValue().get(0));
            }
        }
        String contentType = connection.getContentType();
        connection.disconnect();
        return new Result(status, text, contentType, responseHeaders);
    }

    private static String read(InputStream stream, int maxBytes) throws Exception {
        if (stream == null) return "";
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int read;
        int total = 0;
        while ((read = stream.read(chunk)) != -1) {
            total += read;
            if (total > maxBytes) throw new IllegalStateException("response too large");
            buffer.write(chunk, 0, read);
        }
        stream.close();
        return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
    }

    /**
     * Download straight to a file, byte for byte.
     *
     * {@link #request} decodes the body as UTF-8, which would corrupt a binary;
     * an executable has to be copied as-is, so this streams instead.
     *
     * @return the number of bytes written
     */
    public static long download(String url, java.io.File target, int readTimeoutMs, long maxBytes) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(20000);
        connection.setReadTimeout(readTimeoutMs);
        connection.setInstanceFollowRedirects(true);
        connection.setRequestProperty("user-agent", "TekuCode/" + Freecode.VERSION + " (Android)");
        try {
            int status = connection.getResponseCode();
            if (status >= 400) {
                throw new IllegalStateException("the server answered " + status);
            }
            long total = 0;
            try (InputStream input = connection.getInputStream();
                 java.io.FileOutputStream output = new java.io.FileOutputStream(target)) {
                byte[] chunk = new byte[64 * 1024];
                int read;
                while ((read = input.read(chunk)) != -1) {
                    total += read;
                    if (total > maxBytes) throw new IllegalStateException("that file is too large to install");
                    output.write(chunk, 0, read);
                }
            }
            return total;
        } finally {
            connection.disconnect();
        }
    }

    public static JSONObject getJson(String url, Map<String, String> headers) throws Exception {
        Result result = request("GET", url, null, headers, 20000, 4 * 1024 * 1024);
        return result.json();
    }

    public static JSONObject postJson(String url, JSONObject body, Map<String, String> headers) throws Exception {
        Map<String, String> all = new java.util.HashMap<>();
        all.put("content-type", "application/json");
        if (headers != null) all.putAll(headers);
        Result result = request("POST", url, body.toString(), all, 30000, 4 * 1024 * 1024);
        return result.json();
    }
}
