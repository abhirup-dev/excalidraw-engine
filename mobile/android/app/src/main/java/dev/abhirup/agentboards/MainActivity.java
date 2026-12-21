package dev.abhirup.agentboards;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    // Route cold and warm shares through Capacitor's normal appUrlOpen path.
    // The shared SDK validates the whole URL before changing boards.
    private static Intent asBoardLink(Intent intent) {
        if (Intent.ACTION_SEND.equals(intent.getAction()) && "text/plain".equals(intent.getType())) {
            CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
            if (text != null) return new Intent(Intent.ACTION_VIEW, Uri.parse(text.toString().trim()));
        }
        return intent;
    }

    @Override protected void onCreate(Bundle state) {
        setIntent(asBoardLink(getIntent()));
        super.onCreate(state);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(asBoardLink(intent));
    }
}
