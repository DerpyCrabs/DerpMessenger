package app.derpmessenger;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Message;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedDispatcher;

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {
    private static final String PREFS = "derpmessenger_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String DEFAULT_SERVER_URL = "http://192.168.8.150:4288";
    private static final String ACTION_CONFIGURE_SERVER = "app.derpmessenger.ACTION_CONFIGURE_SERVER";
    private static final int REQ_FILE_CHOOSER = 1001;
    private static final int REQ_MEDIA_PERMS = 1002;

    private FrameLayout rootContainer;
    private WebView webView;
    private LinearLayout errorOverlay;
    private TextView errorDetailView;
    private ValueCallback<Uri[]> filePathCallback;
    private PermissionRequest pendingWebPermission;
    private String currentServerUrl;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        try {
            currentServerUrl = loadServerUrl();

            rootContainer = new FrameLayout(this);
            rootContainer.setBackgroundColor(Color.parseColor("#111317"));
            rootContainer.setLayoutParams(new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
            ));

            rootContainer.setOnApplyWindowInsetsListener((view, insets) -> {
                int left = 0;
                int top = 0;
                int right = 0;
                int bottom = 0;
                if (Build.VERSION.SDK_INT >= 30) {
                    Insets bars = insets.getInsets(
                            WindowInsets.Type.systemBars()
                                    | WindowInsets.Type.displayCutout()
                                    | WindowInsets.Type.ime()
                    );
                    left = bars.left;
                    top = bars.top;
                    right = bars.right;
                    bottom = bars.bottom;
                } else {
                    left = insets.getSystemWindowInsetLeft();
                    top = insets.getSystemWindowInsetTop();
                    right = insets.getSystemWindowInsetRight();
                    bottom = insets.getSystemWindowInsetBottom();
                }
                view.setPadding(left, top, right, bottom);
                if (Build.VERSION.SDK_INT >= 30) {
                    return WindowInsets.CONSUMED;
                }
                return insets.consumeSystemWindowInsets();
            });

            webView = createWebView();
            rootContainer.addView(webView, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
            ));

            errorOverlay = createErrorOverlay();
            errorOverlay.setVisibility(View.GONE);
            rootContainer.addView(errorOverlay, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
            ));

            setContentView(rootContainer);
            rootContainer.post(() -> applySystemBarColors(false));

            if (Build.VERSION.SDK_INT >= 33) {
                try {
                    getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                            OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                            this::handleSmartBack
                    );
                } catch (Throwable ignored) {}
            }

            if (savedInstanceState != null) {
                webView.restoreState(savedInstanceState);
            } else {
                loadApp();
            }

            Intent launchIntent = getIntent();
            if (launchIntent != null && ACTION_CONFIGURE_SERVER.equals(launchIntent.getAction())) {
                showServerDialog();
            }
        } catch (Throwable t) {
            showFatalError(t);
        }
    }

    private void showFatalError(Throwable t) {
        TextView tv = new TextView(this);
        tv.setBackgroundColor(Color.parseColor("#111317"));
        tv.setTextColor(Color.parseColor("#FF8080"));
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        int pad = dp(16);
        tv.setPadding(pad, pad * 3, pad, pad);
        StringBuilder sb = new StringBuilder();
        sb.append("Startup error: ").append(t.toString()).append("\n\n");
        for (StackTraceElement el : t.getStackTrace()) {
            sb.append("at ").append(el.toString()).append("\n");
        }
        tv.setText(sb.toString());
        setContentView(tv);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && ACTION_CONFIGURE_SERVER.equals(intent.getAction())) {
            showServerDialog();
        }
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        // Keep WebView alive across Galaxy Z Fold fold/unfold and rotation; re-apply insets.
        if (rootContainer != null) {
            rootContainer.requestApplyInsets();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    @Override
    protected void onDestroy() {
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        if (pendingWebPermission != null) {
            pendingWebPermission.deny();
            pendingWebPermission = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        handleSmartBack();
    }

    private void handleSmartBack() {
        if (errorOverlay != null && errorOverlay.getVisibility() == View.VISIBLE) {
            moveTaskToBack(true);
            return;
        }
        if (webView == null) {
            finish();
            return;
        }
        String js = "(function(){"
                + "var d=document.querySelector('dialog[open]');"
                + "if(d){var c=d.querySelector('[data-action=\"cancel-confirm\"],[data-action=\"close-reactions\"],[data-action=\"close-panel\"],button[aria-label=\"Close\"]');if(c){c.click();return 'handled';}}"
                + "var menu=document.querySelector('.live-message-menu,.room-context-menu,.expression-picker,.emoji-menu');"
                + "if(menu){document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return 'handled';}"
                + "var insp=document.querySelector('.inspector');"
                + "if(insp){var b=insp.querySelector('[data-action=\"close-panel\"],button[aria-label=\"Close\"]');if(b){b.click();return 'handled';}}"
                + "if(window.matchMedia('(max-width:640px)').matches){"
                + "  var ws=document.querySelector('.workspace');"
                + "  if(ws && !ws.classList.contains('list-open')){"
                + "    var back=document.querySelector('.mobile[data-action=\"list\"]');"
                + "    if(back){back.click();return 'handled';}"
                + "  }"
                + "}"
                + "return 'exit';"
                + "})();";
        webView.evaluateJavascript(js, value -> {
            if (value != null && value.contains("handled")) {
                return;
            }
            if (webView != null && webView.canGoBack()) {
                webView.goBack();
            } else {
                moveTaskToBack(true);
            }
        });
    }

    private WebView createWebView() {
        WebView wv = new WebView(this);
        wv.setBackgroundColor(Color.parseColor("#111317"));
        wv.setOverScrollMode(View.OVER_SCROLL_NEVER);

        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowContentAccess(true);
        s.setAllowFileAccess(false);
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(wv, true);

        wv.addJavascriptInterface(new AndroidBridge(), "DerpAndroid");

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                if (isServerUri(uri)) return false;
                openExternally(uri);
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (url != null && !url.startsWith("about:")) {
                    errorOverlay.setVisibility(View.GONE);
                    syncThemeFromPage();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && request.isForMainFrame()) {
                    CharSequence desc = error != null ? error.getDescription() : "Connection failed";
                    showErrorOverlay(currentServerUrl + "\n" + desc);
                }
            }
        });

        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                    WebView view,
                    ValueCallback<Uri[]> callback,
                    FileChooserParams params
            ) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                String[] accept = params != null ? params.getAcceptTypes() : null;
                if (accept != null && accept.length == 1 && accept[0] != null && !accept[0].trim().isEmpty()) {
                    intent.setType(accept[0].trim());
                } else {
                    intent.setType("*/*");
                    if (accept != null && accept.length > 1) {
                        List<String> valid = new ArrayList<>();
                        for (String t : accept) {
                            if (t != null && !t.trim().isEmpty()) valid.add(t.trim());
                        }
                        if (!valid.isEmpty()) {
                            intent.putExtra(Intent.EXTRA_MIME_TYPES, valid.toArray(new String[0]));
                        }
                    }
                }
                // LAN WebViews may not expose getUserMedia. Use the system recorder for
                // the dedicated audio capture input, keeping the regular picker unchanged.
                if (params != null && params.isCaptureEnabled() && "audio/*".equals(intent.getType())) {
                    try {
                        startActivityForResult(new Intent(android.provider.MediaStore.Audio.Media.RECORD_SOUND_ACTION),
                                REQ_FILE_CHOOSER);
                        return true;
                    } catch (android.content.ActivityNotFoundException unavailable) {
                        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, false);
                    }
                }
                try {
                    startActivityForResult(Intent.createChooser(intent, "Choose file"), REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    filePathCallback.onReceiveValue(null);
                    filePathCallback = null;
                    return false;
                }
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> handleWebPermission(request));
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                WebView.HitTestResult hit = view.getHitTestResult();
                if (hit != null && hit.getExtra() != null) {
                    openExternally(Uri.parse(hit.getExtra()));
                    return false;
                }
                WebView temp = new WebView(MainActivity.this);
                temp.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        if (req != null && req.getUrl() != null) {
                            openExternally(req.getUrl());
                        }
                        v.destroy();
                        return true;
                    }
                });
                ((WebView.WebViewTransport) resultMsg.obj).setWebView(temp);
                resultMsg.sendToTarget();
                return true;
            }
        });

        wv.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            try {
                Uri uri = Uri.parse(url);
                DownloadManager.Request req = new DownloadManager.Request(uri);
                String cookie = CookieManager.getInstance().getCookie(url);
                if (cookie != null) req.addRequestHeader("Cookie", cookie);
                if (userAgent != null) req.addRequestHeader("User-Agent", userAgent);
                String filename = URLUtil.guessFileName(url, contentDisposition, mimetype);
                req.setTitle(filename);
                req.setMimeType(mimetype);
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);
                DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                if (dm != null) {
                    dm.enqueue(req);
                    Toast.makeText(this, "Downloading " + filename, Toast.LENGTH_SHORT).show();
                    return;
                }
            } catch (Exception ignored) {
                // Fall back to external browser below.
            }
            openExternally(Uri.parse(url));
        });

        return wv;
    }

    private void handleWebPermission(PermissionRequest request) {
        if (pendingWebPermission != null) {
            pendingWebPermission.deny();
            pendingWebPermission = null;
        }
        List<String> needed = new ArrayList<>();
        for (String res : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)
                    && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                needed.add(Manifest.permission.RECORD_AUDIO);
            }
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)
                    && checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                needed.add(Manifest.permission.CAMERA);
            }
        }
        if (needed.isEmpty()) {
            request.grant(request.getResources());
        } else {
            pendingWebPermission = request;
            requestPermissions(needed.toArray(new String[0]), REQ_MEDIA_PERMS);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_MEDIA_PERMS && pendingWebPermission != null) {
            PermissionRequest req = pendingWebPermission;
            pendingWebPermission = null;
            List<String> grantedResources = new ArrayList<>();
            for (String res : req.getResources()) {
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        grantedResources.add(res);
                    }
                } else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) {
                    if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                        grantedResources.add(res);
                    }
                } else {
                    grantedResources.add(res);
                }
            }
            if (!grantedResources.isEmpty()) {
                req.grant(grantedResources.toArray(new String[0]));
            } else {
                req.deny();
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_FILE_CHOOSER || filePathCallback == null) return;
        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                results = new Uri[clip.getItemCount()];
                for (int i = 0; i < clip.getItemCount(); i++) {
                    results[i] = clip.getItemAt(i).getUri();
                }
            } else if (data.getData() != null) {
                results = new Uri[]{data.getData()};
            }
        }
        filePathCallback.onReceiveValue(results);
        filePathCallback = null;
    }

    private LinearLayout createErrorOverlay() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setGravity(Gravity.CENTER);
        layout.setBackgroundColor(Color.parseColor("#111317"));
        int pad = dp(28);
        layout.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("Cannot reach DerpMessenger");
        title.setTextColor(Color.parseColor("#F1F2F5"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        title.setGravity(Gravity.CENTER);
        layout.addView(title);

        errorDetailView = new TextView(this);
        errorDetailView.setTextColor(Color.parseColor("#9AA2B1"));
        errorDetailView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        errorDetailView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams detailLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        detailLp.topMargin = dp(10);
        detailLp.bottomMargin = dp(24);
        layout.addView(errorDetailView, detailLp);

        Button retryBtn = new Button(this);
        retryBtn.setText("Retry");
        retryBtn.setAllCaps(false);
        retryBtn.setOnClickListener(v -> loadApp());
        layout.addView(retryBtn);

        Button changeBtn = new Button(this);
        changeBtn.setText("Change server URL");
        changeBtn.setAllCaps(false);
        LinearLayout.LayoutParams btnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        btnLp.topMargin = dp(10);
        changeBtn.setOnClickListener(v -> showServerDialog());
        layout.addView(changeBtn, btnLp);

        return layout;
    }

    private void showErrorOverlay(String detail) {
        if (errorDetailView != null) errorDetailView.setText(detail);
        if (errorOverlay != null) errorOverlay.setVisibility(View.VISIBLE);
    }

    private void loadApp() {
        if (errorOverlay != null) errorOverlay.setVisibility(View.GONE);
        if (webView != null) {
            webView.loadUrl(currentServerUrl);
        }
    }

    private void showServerDialog() {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setSingleLine(true);
        input.setText(currentServerUrl);
        input.setSelection(input.getText().length());

        FrameLayout wrap = new FrameLayout(this);
        int pad = dp(20);
        wrap.setPadding(pad, dp(8), pad, 0);
        wrap.addView(input);

        new AlertDialog.Builder(this)
                .setTitle("DerpMessenger Server URL")
                .setMessage("Enter your desktop LAN or VPN address (e.g. http://192.168.8.150:4288)")
                .setView(wrap)
                .setPositiveButton("Connect", (dialog, which) -> {
                    String normalized = normalizeUrl(input.getText().toString());
                    if (normalized == null) {
                        Toast.makeText(this, "Invalid server URL", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    currentServerUrl = normalized;
                    saveServerUrl(normalized);
                    loadApp();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private String normalizeUrl(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return null;
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            trimmed = "http://" + trimmed;
        }
        while (trimmed.endsWith("/") && trimmed.length() > 8) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        Uri parsed = Uri.parse(trimmed);
        if (parsed.getHost() == null || parsed.getHost().trim().isEmpty()) {
            return null;
        }
        return trimmed;
    }

    private boolean isServerUri(Uri uri) {
        Uri server = Uri.parse(currentServerUrl);
        String scheme = uri.getScheme();
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
            return false;
        }
        if (server.getHost() == null || uri.getHost() == null) return false;
        if (!server.getHost().equalsIgnoreCase(uri.getHost())) return false;
        int serverPort = server.getPort() > 0 ? server.getPort() : ("https".equalsIgnoreCase(server.getScheme()) ? 443 : 80);
        int uriPort = uri.getPort() > 0 ? uri.getPort() : ("https".equalsIgnoreCase(scheme) ? 443 : 80);
        return serverPort == uriPort;
    }

    private void openExternally(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(this, "No app available to open link", Toast.LENGTH_SHORT).show();
        }
    }

    private void syncThemeFromPage() {
        if (webView == null) return;
        webView.evaluateJavascript(
                "(function(){var m=document.querySelector('.workspace');return m&&m.getAttribute('data-theme')==='light'?'light':'dark';})()",
                value -> applySystemBarColors(value != null && value.contains("light"))
        );
    }

    @SuppressWarnings("deprecation")
    private void applySystemBarColors(boolean isLight) {
        try {
            int bg = Color.parseColor(isLight ? "#F5F6F8" : "#111317");
            Window w = getWindow();
            if (w == null) return;
            w.setStatusBarColor(bg);
            w.setNavigationBarColor(bg);
            if (rootContainer != null) rootContainer.setBackgroundColor(bg);
            if (Build.VERSION.SDK_INT >= 30) {
                WindowInsetsController ctrl = w.getInsetsController();
                if (ctrl != null) {
                    int flags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                            | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    ctrl.setSystemBarsAppearance(isLight ? flags : 0, flags);
                }
            }
        } catch (Throwable ignored) {}
    }

    private String loadServerUrl() {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String saved = prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL);
        String normalized = normalizeUrl(saved);
        return normalized != null ? normalized : DEFAULT_SERVER_URL;
    }

    private void saveServerUrl(String url) {
        getSharedPreferences(PREFS, MODE_PRIVATE)
                .edit()
                .putString(KEY_SERVER_URL, url)
                .apply();
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP,
                value,
                getResources().getDisplayMetrics()
        ));
    }

    private final class AndroidBridge {
        @JavascriptInterface
        public void openServerSettings() {
            runOnUiThread(MainActivity.this::showServerDialog);
        }

        @JavascriptInterface
        public void setTheme(boolean isLight) {
            runOnUiThread(() -> applySystemBarColors(isLight));
        }
    }
}
