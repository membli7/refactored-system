package org.aegisos.phone;

import javax.net.ssl.HttpsURLConnection;

// Offline: openConnection configures the request but never connects or sends data.
public class WorkerEndpointTest {
    public static void main(String[] args) throws Exception {
        String trusted = "https://lab.owner.workers.dev";
        for (String path : new String[]{"/preview", "/pair", "/fix"}) {
            HttpsURLConnection connection = WorkerEndpoint.open(trusted, trusted, path);
            if (!connection.getURL().toString().equals(trusted + path)
                    || connection.getInstanceFollowRedirects()) throw new AssertionError(path);
            connection.disconnect();
            for (String input : new String[]{
                    "https://lab.other.workers.dev", "https://other.owner.workers.dev",
                    "http://lab.owner.workers.dev", trusted + ".invalid", trusted + "@other.invalid",
                    trusted + "/", trusted + ":443", trusted + "?redirect", trusted + "#x",
                    trusted + "\n", "", null}) {
                try {
                    WorkerEndpoint.open(trusted, input, path);
                    throw new AssertionError("Accepted " + input + path);
                } catch (SecurityException expected) { }
            }
        }
        try {
            WorkerEndpoint.open(trusted, trusted, "//other.invalid");
            throw new AssertionError("Accepted unexpected path");
        } catch (IllegalArgumentException expected) { }
        System.out.println("Passed preview, pairing, upload, redirect and path checks");
    }
}
