package expo.modules.t3nativecontrols

import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class T3PluginShortcutTest {
  @Test
  fun namesLettersAndDigitsAsClientRuntimeDoes() {
    assertEquals(
      "plugin.shortcut.k.10",
      pluginShortcutCommand(KeyEvent.KEYCODE_K, true, false, false)
    )
    assertEquals(
      "plugin.shortcut.0.01",
      pluginShortcutCommand(KeyEvent.KEYCODE_0, false, true, false)
    )
    assertEquals(
      "plugin.shortcut.z.00",
      pluginShortcutCommand(KeyEvent.KEYCODE_Z, false, false, false)
    )
  }

  @Test
  fun leavesOtherKeysAndAltGrAlone() {
    assertNull(pluginShortcutCommand(KeyEvent.KEYCODE_LEFT_BRACKET, false, false, false))
    assertNull(pluginShortcutCommand(KeyEvent.KEYCODE_K, false, true, true))
  }
}
