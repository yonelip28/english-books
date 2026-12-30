package android.content.pm;

public final class ShortcutInfo {
    public String getId() { return null; }

    public static class Builder {
        public Builder(android.content.Context context, String id) { }
        public Builder setShortLabel(CharSequence label) { return this; }
        public Builder setLongLabel(CharSequence label) { return this; }
        public Builder setIcon(android.graphics.drawable.Icon icon) { return this; }
        public Builder setIntent(android.content.Intent intent) { return this; }
        public ShortcutInfo build() { return null; }
    }
}
