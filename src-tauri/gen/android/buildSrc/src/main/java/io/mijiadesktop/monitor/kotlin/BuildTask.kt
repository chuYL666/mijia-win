import java.io.File
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.TaskAction
import javax.inject.Inject
import org.gradle.process.ExecOperations

/**
 * 直接调用 cargo 构建 Android 动态库，避免 Tauri CLI 在 Windows 上创建符号链接失败的问题。
 */
abstract class BuildTask : DefaultTask() {
    @get:Inject
    abstract val execOperations: ExecOperations

    @Input
    var rootDirRel: String? = null
    @Input
    var projectDir: String? = null
    @Input
    var target: String? = null
    @Input
    var release: Boolean? = null

    private val triples = mapOf(
        "aarch64" to "aarch64-linux-android",
        "armv7" to "armv7-linux-androideabi",
        "i686" to "i686-linux-android",
        "x86_64" to "x86_64-linux-android"
    )
    private val abis = mapOf(
        "aarch64" to "arm64-v8a",
        "armv7" to "armeabi-v7a",
        "i686" to "x86",
        "x86_64" to "x86_64"
    )
    private val clangAbis = mapOf(
        "aarch64" to "aarch64-linux-android30-clang.cmd",
        "armv7" to "armv7a-linux-androideabi30-clang.cmd",
        "i686" to "i686-linux-android30-clang.cmd",
        "x86_64" to "x86_64-linux-android30-clang.cmd"
    )

    @TaskAction
    fun assemble() {
        val rootDirRel = rootDirRel ?: throw GradleException("rootDirRel cannot be null")
        val target = target ?: throw GradleException("target cannot be null")
        val release = release ?: throw GradleException("release cannot be null")
        val triple = triples[target] ?: throw GradleException("unknown target $target")
        val abi = abis[target] ?: throw GradleException("unknown abi for $target")

        val projectRoot = File(projectDir, rootDirRel).canonicalFile
        val isWindows = System.getProperty("os.name").lowercase().startsWith("windows")
        val androidHome = System.getenv("ANDROID_HOME") ?: "/home/user/android-sdk"
        val ndkHome = System.getenv("ANDROID_NDK_HOME") ?: "$androidHome/ndk/27.2.12479018"
        val ndkPrebuilt = if (isWindows) "windows-x86_64" else "linux-x86_64"
        val ndkBin = File(ndkHome, "toolchains/llvm/prebuilt/$ndkPrebuilt/bin")
        val cargoHome = System.getenv("CARGO_HOME") ?: "/home/user/.cargo"
        val cargoExecutable = File(cargoHome, if (isWindows) "bin/cargo.exe" else "bin/cargo")
        val cargoTargetDir = System.getenv("CARGO_TARGET_DIR") ?: File(projectRoot, "target").absolutePath
        val profile = if (release) "release" else "debug"
        val targetOutDir = File(cargoTargetDir, triple)
        val built = File(targetOutDir, "$profile/libmijia_desktop.so")

        val args = mutableListOf(
            "build", "--lib",
            "--target", triple,
            "--no-default-features", "--features", "mobile"
        )
        if (release) args.add("--release")

        val clangName = clangAbis[target]!!.let { if (isWindows) it else it.removeSuffix(".cmd") }
        val arName = if (isWindows) "llvm-ar.exe" else "llvm-ar"
        val pathPrefix = listOf(File(cargoHome, "bin").absolutePath, ndkBin.absolutePath)
        val pathSeparator = if (isWindows) ";" else ":"

        execOperations.exec {
            workingDir(projectRoot)
            executable(cargoExecutable.absolutePath)
            args(args)
            environment("RUSTUP_HOME", System.getenv("RUSTUP_HOME") ?: "/home/user/.rustup")
            environment("CARGO_HOME", cargoHome)
            environment("CARGO_TARGET_DIR", cargoTargetDir)
            environment("ANDROID_NDK_HOME", ndkHome)
            environment("ANDROID_HOME", androidHome)
            environment("PATH", (pathPrefix + System.getenv("PATH")).joinToString(pathSeparator))
            val envSuffix = triple.uppercase().replace('-', '_')
            environment("CARGO_TARGET_${envSuffix}_LINKER", File(ndkBin, clangName).absolutePath)
            environment("CC_${triple.replace('-', '_')}", File(ndkBin, clangName).absolutePath)
            environment("AR_${triple.replace('-', '_')}", File(ndkBin, arName).absolutePath)
        }.assertNormalExitValue()

        if (!built.exists()) throw GradleException("未找到构建产物: ${built.absolutePath}")

        val jniDir = File(projectDir, "src/main/jniLibs/$abi")
        jniDir.mkdirs()
        val dst = File(jniDir, "libmijia_desktop.so")
        if (dst.exists() || java.nio.file.Files.isSymbolicLink(dst.toPath())) {
            dst.delete()
        }
        built.copyTo(dst, overwrite = true)
        logger.lifecycle("已复制 ${built.name} -> ${dst.absolutePath}")
    }
}

