package expo.modules.keyboardresize

import android.graphics.Rect
import android.os.Build
import android.view.View
import android.view.ViewTreeObserver
import android.view.WindowInsets
import android.view.WindowManager
import androidx.annotation.RequiresApi
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.uimanager.PixelUtil
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Klavye AÇIKKEN yüksekliği değişince (ör. klavyenin kendi emoji paneli harflerden uzun) `keyboardDidShow`u
 * yeni ölçüyle yeniden gönderir.
 *
 * Neden: React Native 0.81 Android 11+'da bu olayı yalnız görünür/gizli geçişinde gönderiyor
 * (`ReactRootView.checkForKeyboardEvents`), boy değişimini yutuyor; mesaj kutusu eski payla kalıp panelin
 * arkasına giriyordu. Android 10 ve altındaki eski yol boy değişimini zaten bildiriyor, orada dinleyici kurulmaz.
 *
 * Olay adı ve gövdesi RN'inkiyle BİREBİR aynı: `Keyboard.addListener` ve `KeyboardAvoidingView` kullanan
 * bütün ekranlar JS değişikliği olmadan düzelir. JS tarafı yoktur, modül kendiliğinden çalışır.
 */
class KeyboardResizeModule : Module() {
  private var observedView: View? = null
  private var lastHeight: Int? = null

  private val layoutListener = ViewTreeObserver.OnGlobalLayoutListener {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) observedView?.let(::checkHeight)
  }

  override fun definition() = ModuleDefinition {
    Name("KeyboardResize")

    // Modül oluşurken etkinlik zaten öndeyse Expo bu olayı kendisi de tetikler.
    OnActivityEntersForeground { attach() }

    OnDestroy { observedView?.post { detach() } }
  }

  private fun attach() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
    val activity = appContext.currentActivity ?: return
    activity.runOnUiThread {
      val decorView = activity.window.decorView
      if (observedView === decorView) return@runOnUiThread
      detach()
      observedView = decorView
      decorView.viewTreeObserver.addOnGlobalLayoutListener(layoutListener)
    }
  }

  private fun detach() {
    observedView?.viewTreeObserver?.removeOnGlobalLayoutListener(layoutListener)
    observedView = null
    lastHeight = null
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun checkHeight(view: View) {
    val insets = view.rootWindowInsets ?: return
    if (!insets.isVisible(WindowInsets.Type.ime())) {
      lastHeight = null
      return
    }
    val height = insets.getInsets(WindowInsets.Type.ime()).bottom -
      insets.getInsets(WindowInsets.Type.systemBars()).bottom
    val previous = lastHeight
    lastHeight = height
    // İlk açılışı RN kendisi bildiriyor; burada yalnız sonraki boy değişimleri.
    if (previous != null && previous != height) emitKeyboardDidShow(view, height)
  }

  private fun emitKeyboardDidShow(view: View, height: Int) {
    val reactContext = appContext.reactContext as? ReactContext ?: return
    if (!reactContext.hasActiveReactInstance()) return
    val frame = Rect().also(view::getWindowVisibleDisplayFrame)
    val softInputMode = (view.layoutParams as? WindowManager.LayoutParams)?.softInputMode
    val screenY =
      if (softInputMode == WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING) frame.bottom - height else frame.bottom

    val endCoordinates = Arguments.createMap().apply {
      putDouble("height", dip(height))
      putDouble("screenX", dip(frame.left))
      putDouble("width", dip(frame.width()))
      putDouble("screenY", dip(screenY))
    }
    val payload = Arguments.createMap().apply {
      putMap("endCoordinates", endCoordinates)
      putString("easing", "keyboard")
      putDouble("duration", 0.0)
    }
    reactContext.emitDeviceEvent("keyboardDidShow", payload)
  }

  private fun dip(px: Int): Double = PixelUtil.toDIPFromPixel(px.toFloat()).toDouble()
}
