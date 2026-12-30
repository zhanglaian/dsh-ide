package com.dshmobile.dsh_mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/**
 * 隧道保活用的前台服务。
 *
 * 它**不做任何转发** —— 转发、心跳、自动端口发现全都留在 Dart 侧，这里一行逻辑都不碰。
 * 它唯一的作用是把进程从「cached」挪到「foreground service」状态：
 * 安卓只会冻结 cached 进程，一旦进程处在 fg-service 状态，
 * Dart isolate 里的定时器与 socket 就会照常跑，SSH 长连接才活得下来。
 *
 * 为什么是 START_NOT_STICKY：
 * 服务被系统杀掉后如果按 STICKY 重启，重启出来的是一个**只有服务、没有 Flutter 引擎**
 * 的进程 —— 通知上写着「运行中」，实际一根隧道都没有，那是最坏的一种谎话。
 * 应用被重新打开时 Dart 侧会自动重连，那时再把服务起回来。
 */
class TunnelForegroundService : Service() {

    companion object {
        const val CHANNEL_ID = "dsh_tunnel"
        const val NOTIFICATION_ID = 4201
        const val ACTION_START = "com.dshmobile.dsh_mobile.action.START"
        const val ACTION_STOP = "com.dshmobile.dsh_mobile.action.STOP"
        const val EXTRA_TITLE = "title"
        const val EXTRA_TEXT = "text"

        /** 让 Activity 能问一句"服务在跑吗"。 */
        @Volatile
        var running: Boolean = false
            private set

        fun start(context: Context, title: String, text: String) {
            val intent = Intent(context, TunnelForegroundService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_TEXT, text)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, TunnelForegroundService::class.java))
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }

        val title = intent?.getStringExtra(EXTRA_TITLE) ?: getString(R.string.app_name)
        val text = intent?.getStringExtra(EXTRA_TEXT) ?: ""

        val notification = buildNotification(title, text)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            // API 34+ 必须声明类型，类型还必须与 manifest 里写的、以及持有的权限一致，
            // 否则 startForeground 直接抛异常。用 specialUse：dataSync 从 Android 15 起
            // 有 6 小时/24 小时的运行上限，长驻隧道会被系统掐掉。
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }

        acquireLocks()
        running = true
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = false
        releaseLocks()
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // 用户从最近任务里划掉应用 == "我要它停"，不要偷偷活着。
        // （START_NOT_STICKY + 这里主动停，行为与直觉一致。）
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return
        }
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(CHANNEL_ID) != null) {
            return
        }
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.keep_alive_channel_name),
            // LOW：不响、不震、不弹横幅，只在通知栏里安静地待着。
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.keep_alive_channel_description)
            setShowBadge(false)
            enableVibration(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(title: String, text: String): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }

        return builder
            .setContentTitle(title)
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_stat_tunnel)
            .setContentIntent(open)
            .setOngoing(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .build()
    }

    /**
     * 两把锁各管一件事：
     * - PARTIAL_WAKE_LOCK：屏幕可以灭，但 CPU 不为省电把我们的进程按下去；
     * - WifiLock：Wi-Fi 省电模式不会为了省电把 socket 掐掉。
     *
     * 全部包在 try/catch 里：某些定制 ROM 会在缺权限时直接抛，
     * 而"保活打了折扣"绝不该变成"连不上"。
     */
    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val power = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dsh:tunnel")
                wakeLock?.setReferenceCounted(false)
            }
            if (wakeLock?.isHeld == false) {
                wakeLock?.acquire()
            }
        } catch (_: Throwable) {
            wakeLock = null
        }

        try {
            if (wifiLock == null) {
                val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "dsh:tunnel")
                wifiLock?.setReferenceCounted(false)
            }
            if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }
        } catch (_: Throwable) {
            wifiLock = null
        }
    }

    private fun releaseLocks() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Throwable) {
            // 忽略。
        }
        wakeLock = null

        try {
            if (wifiLock?.isHeld == true) {
                wifiLock?.release()
            }
        } catch (_: Throwable) {
            // 忽略。
        }
        wifiLock = null
    }
}
