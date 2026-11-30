package com.medicalportal.medical_portal

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal class OfflineVault(context: Context, messenger: BinaryMessenger) {
    private val directory = File(context.noBackupFilesDir, "personal-records")
    private val namePattern = Regex("[a-f0-9]{32}\\.(record|image)")
    private val keyAlias = "meditrust.personal-records.v1"

    init {
        MethodChannel(messenger, "medical_portal/personal_records", io.flutter.plugin.common.StandardMethodCodec.INSTANCE,
            messenger.makeBackgroundTaskQueue()).setMethodCallHandler(::handle)
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        check(directory.list()?.isEmpty() != false)
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
            generateKey()
        }
    }

    private fun handle(call: MethodCall, result: MethodChannel.Result) {
        try {
            if (call.method == "list") {
                result.success(directory.list()?.filter { namePattern.matches(it) && it.endsWith(".record") } ?: emptyList<String>())
                return
            }
            val name = requireNotNull(call.argument<String>("name"))
            require(namePattern.matches(name))
            val file = AtomicFile(File(directory, name))
            when (call.method) {
                "read" -> {
                    val payload = file.openRead().use {
                        require(it.channel.size() in 28L..((8 * 1024 * 1024) + 28).toLong())
                        it.readBytes()
                    }
                    require(payload.size in 28..((8 * 1024 * 1024) + 28))
                    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                    cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, payload, 0, 12))
                    cipher.updateAAD(name.toByteArray())
                    result.success(cipher.doFinal(payload, 12, payload.size - 12))
                }
                "write" -> {
                    val bytes = requireNotNull(call.argument<ByteArray>("bytes"))
                    require(bytes.size <= 8 * 1024 * 1024)
                    check(directory.isDirectory || directory.mkdirs())
                    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                    cipher.init(Cipher.ENCRYPT_MODE, key())
                    require(cipher.iv.size == 12)
                    cipher.updateAAD(name.toByteArray())
                    val stream = file.startWrite()
                    try {
                        stream.write(cipher.iv)
                        stream.write(cipher.doFinal(bytes))
                        file.finishWrite(stream)
                    } catch (error: Exception) {
                        file.failWrite(stream)
                        throw error
                    }
                    check(file.baseFile.length() == bytes.size + 28L && !File(directory, "$name.new").exists())
                    result.success(null)
                }
                "delete" -> {
                    file.delete()
                    check(!file.baseFile.exists())
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        } catch (_: Exception) {
            result.error("local_record_unavailable", null, null)
        }
    }
}
