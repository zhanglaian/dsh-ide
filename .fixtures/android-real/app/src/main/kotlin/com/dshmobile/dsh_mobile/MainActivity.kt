package com.dshmobile.dsh_mobile

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

/**
 * 唯一一处原生代码：把"保活"和"省电白名单"这类**只有系统 API 能做**的事
 * 暴露给 Dart。
 *
 * 设计原则（和整个项目一致）：**真相在 Dart 侧**，这里只做动作与查询，
 * 不持有任何业务状态；任何一个方法失败都返回 false，绝不抛回 Dart ——
 * 保活只是锦上添花，它坏了不该让隧道也用不了。
 */
class MainActivity : FlutterActivity() {

    private companion object {
        const val CHANNEL = "dsh_mobile/platform"
        const val REQUEST_NOTIFICATIONS = 9101

        /** 各家 ROM 的"自启动管理"页面。按优先级试，全都失败就跳应用详情页。 */
        val AUTOSTART_CANDIDATES = listOf(
            // vivo / iQOO（OriginOS、Funtouch）—— 在开发机真机上确认存在。
            ComponentName(
                "com.vivo.permissionmanager",
                "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
            ),
            ComponentName(
                "com.iqoo.secure",
                "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity",
            ),
            // 小米 / 红米
            ComponentName(
                "com.miui.securitycenter",
                "com.miui.permcenter.autostart.AutoStartManagementActivity",
            ),
            // 华为 / 荣耀
            ComponentName(
                "com.huawei.systemmanager",
                "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            ),
            // OPPO / 一加
            ComponentName(
                "com.coloros.safecenter",
                "com.coloros.safecenter.permission.startup.StartupAppListActivity",
            ),
            // 三星
            ComponentName(
                "com.samsung.android.lool",
                "com.samsung.android.sm.ui.battery.BatteryActivity",
            ),
        )
    }

    // 通知权限请求是异步的，答案要还回 Dart，所以先把 result 存下来。
    private var pendingPermissionResult: MethodChannel.Result? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "startKeepAlive" -> {
                        val title = call.argument<String>("title") ?: getString(R.string.app_name)
                        val text = call.argument<String>("text") ?: ""
                        try {
                            TunnelForegroundService.start(this, title, text)
                            result.success(true)
                        } catch (error: Throwable) {
                            // Android 14+ 类型/权限不匹配会在这里抛
                            // （包括 ForegroundServiceStartNotAllowedException）。
                            // 返回 false，让 Dart 侧走"没保活"的降级路径。
                            result.success(false)
                        }
                    }

                    "stopKeepAlive" -> {
                        try {
                            TunnelForegroundService.stop(this)
                        } catch (_: Throwable) {
                            // 忽略。
                        }
                        result.success(true)
                    }

                    "keepAliveStatus" -> result.success(
                        mapOf(
                            "running" to TunnelForegroundService.running,
                            "notificationsAllowed" to notificationsAllowed(),
                            "ignoringBatteryOptimizations" to ignoringBatteryOptimizations(),
                        ),
                    )

                    "requestNotificationPermission" -> requestNotificationPermission(result)

                    "requestIgnoreBatteryOptimizations" ->
                        result.success(requestIgnoreBatteryOptimizations())

                    "openAutostartSettings" -> result.success(openAutostartSettings())

                    else -> result.notImplemented()
                }
            }
    }

    // ---- 通知权限（Android 13+） ----

    private fun notificationsAllowed(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return true
        }
        return checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
    }

    private fun requestNotificationPermission(result: MethodChannel.Result) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || notificationsAllowed()) {
            result.success(true)
            return
        }
        if (pendingPermissionResult != null) {
            // 已经有一次在等，别叠加（结果只有一个能回去）。
            result.success(false)
            return
        }
        pendingPermissionResult = result
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATIONS)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_NOTIFICATIONS) {
            return
        }
        val result = pendingPermissionResult ?: return
        pendingPermissionResult = null
        val granted = grantResults.isNotEmpty() &&
            grantResults[0] == PackageManager.PERMISSION_GRANTED
        result.success(granted)
    }

    // ---- 电池优化白名单 ----

    /**
     * 是否已在白名单里。
     *
     * 在名单里 = 系统不会在 Doze 时限制它的网络与定时器，
     * 对"长期挂着一条 TCP"来说这是最实质的一条豁免。
     */
    private fun ignoringBatteryOptimizations(): Boolean {
        return try {
            val power = getSystemService(Context.POWER_SERVICE) as PowerManager
            power.isIgnoringBatteryOptimizations(packageName)
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * 一键申请。两条路：
     * 1. 直接弹系统对话框（需要 manifest 里的 REQUEST_IGNORE_BATTERY_OPTIMIZATIONS）；
     * 2. 弹不出来就跳到系统的"电池优化"列表页 —— 这条路不需要任何权限。
     *
     * 第二条是保底：Google Play 把那条权限列为**受限权限**，
     * 将来要上架时删掉权限声明即可，功能退化成"跳设置页"，不会坏。
     */
    private fun requestIgnoreBatteryOptimizations(): Boolean {
        if (ignoringBatteryOptimizations()) {
            return true
        }
        try {
            startActivity(
                Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:$packageName")
                },
            )
            return true
        } catch (_: Throwable) {
            // 落到下面的设置页。
        }
        return try {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            true
        } catch (_: Throwable) {
            false
        }
    }

    // ---- 自启动管理（各家 ROM 各自的页面） ----

    private fun openAutostartSettings(): Boolean {
        for (component in AUTOSTART_CANDIDATES) {
            try {
                startActivity(
                    Intent().apply {
                        this.component = component
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    },
                )
                return true
            } catch (_: Throwable) {
                // 这台机器没有这个页面，试下一个。
            }
        }
        // 都没有就退到应用详情页 —— 用户在那里至少能找到"电池"和"权限"。
        return try {
            startActivity(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.parse("package:$packageName")
                },
            )
            true
        } catch (_: Throwable) {
            false
        }
    }
}
