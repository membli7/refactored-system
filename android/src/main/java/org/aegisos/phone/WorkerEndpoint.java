package org.aegisos.phone;

import java.io.IOException;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;

/** The QR and stored preferences can confirm the destination, never select it. */
final class WorkerEndpoint {
    private WorkerEndpoint() {}

    static HttpsURLConnection open(String trusted, String supplied, String path) throws IOException {
        if (!trusted.equals(supplied) || !trusted.startsWith("https://")) {
            throw new SecurityException("Unexpected dashboard origin");
        }
        if (!"/preview".equals(path) && !"/pair".equals(path) && !"/fix".equals(path)) {
            throw new IllegalArgumentException("Unexpected endpoint");
        }
        HttpsURLConnection connection = (HttpsURLConnection) new URL(trusted + path).openConnection();
        connection.setInstanceFollowRedirects(false);
        return connection;
    }
}
