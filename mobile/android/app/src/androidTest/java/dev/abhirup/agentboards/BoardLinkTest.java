package dev.abhirup.agentboards;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class BoardLinkTest {
    private boolean resolves(String link) {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(link));
        intent.addCategory(Intent.CATEGORY_BROWSABLE);
        intent.setPackage(context.getPackageName());
        return intent.resolveActivity(context.getPackageManager()) != null;
    }

    @Test public void onlyHandlesBoardPathsOnConfiguredHost() {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        int id = context.getResources().getIdentifier("board_suffix", "string", context.getPackageName());
        if (id != 0) {
            String origin = "http://desktop." + context.getString(id) + ":3077";
            assertTrue(resolves(origin + "/b/demo"));
            assertFalse(resolves(origin + "/boards/demo"));
            assertFalse(resolves(origin + "/other"));
        }
        assertFalse(resolves("https://other.invalid/b/demo"));
        Intent share = new Intent(Intent.ACTION_SEND).setType("text/plain").setPackage(context.getPackageName());
        assertNotNull(share.resolveActivity(context.getPackageManager()));
    }
}
