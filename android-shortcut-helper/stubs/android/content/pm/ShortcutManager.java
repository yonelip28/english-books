package android.content.pm;

public class ShortcutManager {
    public boolean isRequestPinShortcutSupported() { return false; }
    public java.util.List<ShortcutInfo> getPinnedShortcuts() { return null; }
    public boolean updateShortcuts(java.util.List<ShortcutInfo> shortcuts) { return false; }
    public boolean requestPinShortcut(ShortcutInfo info, android.content.IntentSender result) { return false; }
}
