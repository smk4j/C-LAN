package app.clan.client

import android.os.Bundle
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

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
}
