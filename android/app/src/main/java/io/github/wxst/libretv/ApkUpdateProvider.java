package io.github.wxst.libretv;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.Locale;

/**
 * 极简只读 ContentProvider：仅向系统安装器暴露应用缓存目录中的单个已校验更新包，
 * 避免引入 AndroidX 依赖并保持 Phone / TV 双包名 Authority 相互隔离。
 */
public class ApkUpdateProvider extends ContentProvider {
    static final String AUTHORITY_SUFFIX = ".updateprovider";
    static final String UPDATES_DIR_NAME = "updates";
    static final String UPDATE_FILE_NAME = "libretv-update.apk";
    static final String UPDATE_PART_FILE_NAME = "libretv-update.apk.part";
    static final String UPDATE_URI_PATH = "/update/" + UPDATE_FILE_NAME;
    static final String DISPLAY_NAME = "LibreTV-update.apk";
    static final String MIME_TYPE_APK = "application/vnd.android.package-archive";

    static File getUpdatesDir(Context context) {
        return new File(context.getCacheDir(), UPDATES_DIR_NAME);
    }

    static File getUpdateFile(Context context) {
        return new File(getUpdatesDir(context), UPDATE_FILE_NAME);
    }

    static File getUpdatePartFile(Context context) {
        return new File(getUpdatesDir(context), UPDATE_PART_FILE_NAME);
    }

    static String getAuthority(Context context) {
        return context.getPackageName() + AUTHORITY_SUFFIX;
    }

    static Uri getUpdateUri(Context context) {
        return new Uri.Builder()
                .scheme("content")
                .authority(getAuthority(context))
                .path(UPDATE_URI_PATH)
                .build();
    }

    static boolean isValidUpdatePath(String path) {
        return UPDATE_URI_PATH.equals(path);
    }

    static boolean isReadOnlyMode(String mode) {
        if (mode == null) return false;
        return "r".equals(mode.trim().toLowerCase(Locale.ROOT));
    }

    private File resolveAuthorizedFile(Uri uri) {
        Context context = getContext();
        if (context == null || uri == null) return null;
        if (!"content".equalsIgnoreCase(uri.getScheme())) return null;
        if (!getAuthority(context).equals(uri.getAuthority())) return null;
        if (!isValidUpdatePath(uri.getPath())) return null;
        File dir = getUpdatesDir(context);
        File file = getUpdateFile(context);
        try {
            String dirPath = dir.getCanonicalPath();
            if (!dirPath.endsWith(File.separator)) dirPath += File.separator;
            String filePath = file.getCanonicalPath();
            if (!filePath.startsWith(dirPath)) return null;
            return file;
        } catch (IOException e) {
            return null;
        }
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public String getType(Uri uri) {
        return resolveAuthorizedFile(uri) != null ? MIME_TYPE_APK : null;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File file = resolveAuthorizedFile(uri);
        if (file == null || !file.isFile()) return null;
        String[] columns = (projection != null && projection.length > 0)
                ? projection
                : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(columns, 1);
        Object[] row = new Object[columns.length];
        for (int i = 0; i < columns.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(columns[i])) {
                row[i] = DISPLAY_NAME;
            } else if (OpenableColumns.SIZE.equals(columns[i])) {
                row[i] = file.length();
            } else {
                row[i] = null;
            }
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!isReadOnlyMode(mode)) {
            throw new SecurityException("Only read-only access is allowed");
        }
        File file = resolveAuthorizedFile(uri);
        if (file == null) {
            throw new FileNotFoundException("Invalid update URI");
        }
        if (!file.isFile()) {
            throw new FileNotFoundException("Update package not found");
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("Read-only provider");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("Read-only provider");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("Read-only provider");
    }
}
