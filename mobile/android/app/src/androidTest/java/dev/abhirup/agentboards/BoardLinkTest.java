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
        String origin = "https://mtpl-10440.tail5d69e.ts.net:9443";
        assertTrue(resolves(origin + "/boards/demo#token"));
        assertFalse(resolves(origin + "/other"));
        assertFalse(resolves("https://other.invalid:9443/boards/demo#token"));
    }
}
