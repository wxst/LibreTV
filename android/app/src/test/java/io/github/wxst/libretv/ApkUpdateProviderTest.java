package io.github.wxst.libretv;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class ApkUpdateProviderTest {
    @Test
    public void isValidUpdatePath_acceptsOnlySingleUpdateApkPath() {
        assertTrue(ApkUpdateProvider.isValidUpdatePath("/update/libretv-update.apk"));
        assertFalse(ApkUpdateProvider.isValidUpdatePath(null));
        assertFalse(ApkUpdateProvider.isValidUpdatePath(""));
        assertFalse(ApkUpdateProvider.isValidUpdatePath("/update/../libretv-update.apk"));
        assertFalse(ApkUpdateProvider.isValidUpdatePath("/update/other.apk"));
        assertFalse(ApkUpdateProvider.isValidUpdatePath("/cache/libretv-update.apk"));
        assertFalse(ApkUpdateProvider.isValidUpdatePath("update/libretv-update.apk"));
    }

    @Test
    public void isReadOnlyMode_rejectsWriteModes() {
        assertTrue(ApkUpdateProvider.isReadOnlyMode("r"));
        assertTrue(ApkUpdateProvider.isReadOnlyMode(" R "));
        assertFalse(ApkUpdateProvider.isReadOnlyMode(null));
        assertFalse(ApkUpdateProvider.isReadOnlyMode(""));
        assertFalse(ApkUpdateProvider.isReadOnlyMode("rw"));
        assertFalse(ApkUpdateProvider.isReadOnlyMode("w"));
        assertFalse(ApkUpdateProvider.isReadOnlyMode("wt"));
    }
}
