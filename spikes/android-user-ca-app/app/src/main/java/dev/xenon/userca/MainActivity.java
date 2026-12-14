package dev.xenon.userca;

import android.app.Activity;
import android.os.Bundle;
import android.widget.TextView;
import java.net.HttpURLConnection;
import java.net.URL;

/** Fetches one HTTPS page on launch and shows the outcome, so a capture shows whether it was read. */
public class MainActivity extends Activity {
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        TextView view = new TextView(this);
        view.setText("Fetching…");
        setContentView(view);
        new Thread(() -> {
            String result;
            try {
                HttpURLConnection c = (HttpURLConnection)
                        new URL("https://example.com/?xenon-debug-app").openConnection();
                result = "HTTP " + c.getResponseCode();
                c.disconnect();
            } catch (Exception e) {
                result = "Failed: " + e;
            }
            String shown = result;
            runOnUiThread(() -> view.setText(shown));
        }).start();
    }
}
