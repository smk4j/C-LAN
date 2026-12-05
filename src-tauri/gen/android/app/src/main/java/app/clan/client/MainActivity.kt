package app.clan.client

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Bundle
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var multicastLock: WifiManager.MulticastLock? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    try {
      val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
      multicastLock = wifi.createMulticastLock("c-lan-discovery").also { lock ->
        lock.setReferenceCounted(true)
        lock.acquire()
      }
    } catch (_: Throwable) {
      // Best effort: multicast lock may fail on some devices.
    }

    val contentView = findViewById<View>(android.R.id.content)
    val initialPaddingLeft = contentView.paddingLeft
    val initialPaddingTop = contentView.paddingTop
    val initialPaddingRight = contentView.paddingRight
    val initialPaddingBottom = contentView.paddingBottom
    ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->
      val safeInsets = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
      )
      view.setPadding(
        initialPaddingLeft + safeInsets.left,
        initialPaddingTop + safeInsets.top,
        initialPaddingRight + safeInsets.right,
        initialPaddingBottom + safeInsets.bottom,
      )
      windowInsets
    }
    ViewCompat.requestApplyInsets(contentView)
  }

  override fun onDestroy() {
    try {
      multicastLock?.let { if (it.isHeld) it.release() }
    } catch (_: Throwable) {
      // ignore
    }
    multicastLock = null
    super.onDestroy()
  }
}
