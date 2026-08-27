// Copyright Cloudfort. All Rights Reserved.

package ir.cloudfort.callum

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

/**
 * React Native package registration for CallumVoice native module.
 *
 * Add this to your MainApplication.java/kt:
 * ```
 * override fun getPackages(): List<ReactPackage> {
 *     return listOf(
 *         MainReactPackage(),
 *         CallumVoicePackage()
 *     )
 * }
 * ```
 */
class CallumVoicePackage : ReactPackage {

    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
        return listOf(CallumVoiceModule(reactContext))
    }

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
        return emptyList()
    }
}
