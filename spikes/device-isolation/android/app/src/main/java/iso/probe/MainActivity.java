package iso.probe;

import android.accounts.Account;
import android.accounts.AccountManager;
import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.widget.TextView;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.json.JSONObject;

/**
 * Shows, as JSON, which markers this app can still see. With the extra "plant" it first writes that
 * marker everywhere it can. With "wipe" it removes its account. It reads nothing but its own markers.
 */
public class MainActivity extends Activity {
    private static String memory;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        show(getIntent());
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        show(intent);
    }

    private void show(Intent intent) {
        TextView view = new TextView(this);
        view.setContentDescription("report");
        try {
            File file = new File(getFilesDir(), "marker.txt");
            AccountManager accounts = AccountManager.get(this);
            String plant = intent.getStringExtra("plant");
            if (plant != null) {
                Files.write(file.toPath(), plant.getBytes(StandardCharsets.UTF_8));
                getSharedPreferences("p", 0).edit().putString("marker", plant).commit();
                memory = plant;
                accounts.addAccountExplicitly(new Account(plant, getPackageName()), null, null);
            }
            if (intent.hasExtra("wipe")) {
                for (Account a : accounts.getAccountsByType(getPackageName())) accounts.removeAccountExplicitly(a);
            }
            JSONObject report = new JSONObject();
            report.put("file", file.exists()
                ? new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8) : "");
            report.put("prefs", getSharedPreferences("p", 0).getString("marker", ""));
            report.put("memory", memory == null ? "" : memory);
            Account[] mine = accounts.getAccountsByType(getPackageName());
            report.put("account", mine.length == 0 ? "" : mine[0].name);
            view.setText(report.toString());
        } catch (Exception e) {
            view.setText("{\"error\":\"" + e.getClass().getSimpleName() + "\"}");
        }
        setContentView(view);
    }
}
