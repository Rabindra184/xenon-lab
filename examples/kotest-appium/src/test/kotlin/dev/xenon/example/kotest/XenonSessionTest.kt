package dev.xenon.example.kotest

import com.sun.net.httpserver.HttpServer
import io.appium.java_client.android.options.UiAutomator2Options
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.core.spec.style.FunSpec
import io.kotest.matchers.shouldBe
import io.kotest.matchers.string.shouldContain
import io.kotest.matchers.string.shouldMatch
import io.kotest.matchers.string.shouldNotContain
import java.net.InetSocketAddress
import java.net.URI
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.CopyOnWriteArrayList

private data class Seen(val path: String, val uri: String, val key: String?, val body: String)

private val env = mapOf("XENON_HUB_URL" to "http://hub:4723/", "XENON_API_KEY" to "key-123")

/** A key file holding [text], with [mode] (`rw-------` unless said). */
private fun keyFile(text: String, mode: String = "rw-------"): Path {
    val file = Files.createTempFile("xenon-key", ".txt")
    file.toFile().deleteOnExit()
    Files.writeString(file, text)
    Files.setPosixFilePermissions(file, PosixFilePermissions.fromString(mode))
    return file
}

class XenonSessionTest : FunSpec({
    test("the WebDriver address is the Hub's origin and /wd/hub") {
        XenonConfig.fromEnv(env).webDriverUrl shouldBe URI("http://hub:4723/wd/hub")
        XenonConfig.fromEnv(env + ("XENON_HUB_URL" to "https://hub")).webDriverUrl shouldBe
            URI("https://hub/wd/hub")
    }

    test("an unset build name is made once and shared by every spec") {
        val first = XenonConfig.fromEnv(env).build
        first shouldMatch Regex("local-\\d{8}-\\d{6}")
        Thread.sleep(1100)
        XenonConfig.fromEnv(env + ("XENON_BUILD" to " ")).build shouldBe first
        XenonConfig.fromEnv(env + ("XENON_BUILD" to "nightly-7")).build shouldBe "nightly-7"
    }

    test("the key is not in the text of the settings") {
        XenonConfig.fromEnv(env).toString() shouldNotContain "key-123"
    }

    test("a key that cannot go in a header is refused without being echoed") {
        for (key in listOf("xk_first\nxk_second", "xk_first xk_second", "xk_firsté")) {
            val refused = shouldThrow<IllegalStateException> {
                XenonConfig.fromEnv(env + ("XENON_API_KEY" to key))
            }
            refused.message!! shouldContain "XENON_API_KEY"
            refused.stackTraceToString() shouldNotContain "xk_first"
        }
    }

    test("a key file is read, trimmed, and wins over XENON_API_KEY") {
        val file = keyFile("xk_from_file\n")
        val noKey = env - "XENON_API_KEY"
        XenonConfig.fromEnv(noKey + ("XENON_API_KEY_FILE" to file.toString())).apiKey shouldBe
            "xk_from_file"
        XenonConfig.fromEnv(env + ("XENON_API_KEY_FILE" to file.toString())).apiKey shouldBe
            "xk_from_file"
        XenonConfig.fromEnv(env + ("XENON_API_KEY_FILE" to "")).apiKey shouldBe "key-123"
    }

    test("a key file that is missing, shared, empty or not one line is refused by name only") {
        val noKey = env - "XENON_API_KEY"
        val missing = Path.of(System.getProperty("java.io.tmpdir"), "xenon-no-such-key-file")
        val cases = listOf(
            missing to "cannot read",
            Path.of(System.getProperty("java.io.tmpdir")) to "not a file",
            Path.of(" ") to "cannot read",
            keyFile("xk_secret_shared", "rw-r--r--") to "chmod 600",
            keyFile(" \n") to "is empty",
            keyFile("xk_secret_one\nxk_secret_two") to "line break",
        )
        for ((file, says) in cases) {
            val refused = shouldThrow<IllegalStateException> {
                XenonConfig.fromEnv(noKey + ("XENON_API_KEY_FILE" to file.toString()))
            }
            refused.message!! shouldContain "XENON_API_KEY_FILE"
            refused.message!! shouldContain says
            refused.stackTraceToString() shouldNotContain "xk_secret"
        }
    }

    test("a missing setting is named") {
        shouldThrow<IllegalStateException> { XenonConfig.fromEnv(emptyMap()) }
            .message!! shouldContain "XENON_HUB_URL"
        val noKey = shouldThrow<IllegalStateException> { XenonConfig.fromEnv(env - "XENON_API_KEY") }
        noKey.message!! shouldContain "XENON_API_KEY"
        noKey.message!! shouldContain "XENON_API_KEY_FILE"
    }

    test("an address with anything but scheme, host and port is refused without being echoed") {
        val bad = listOf(
            "http://u:key-123@hub",
            "http://hub/key-123",
            "http://hub?k=key-123",
            "http://hub#key-123",
            "key-123:4723",
            "http://key 123",
        )
        for (address in bad) {
            val refused = shouldThrow<IllegalStateException> {
                XenonConfig.fromEnv(env + ("XENON_HUB_URL" to address))
            }
            refused.stackTraceToString() shouldNotContain "key-123"
            refused.stackTraceToString() shouldNotContain "key 123"
        }
    }

    test("a new session sends the key in the Hub's header and the build name") {
        val seen = CopyOnWriteArrayList<Seen>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { exchange ->
            seen += Seen(
                exchange.requestURI.path,
                exchange.requestURI.toString(),
                exchange.requestHeaders.getFirst("X-Xenon-API-Key"),
                exchange.requestBody.readBytes().decodeToString(),
            )
            val reply = """{"value":{"error":"session not created","message":"no","stacktrace":""}}"""
                .toByteArray()
            exchange.responseHeaders.add("Content-Type", "application/json")
            exchange.sendResponseHeaders(500, reply.size.toLong())
            exchange.responseBody.use { it.write(reply) }
        }
        server.start()
        try {
            val config = XenonConfig.fromEnv(
                env + ("XENON_HUB_URL" to "http://127.0.0.1:${server.address.port}") +
                    ("XENON_BUILD" to "nightly-7"),
            )

            val refused = shouldThrow<Exception> { androidSession(config, UiAutomator2Options()) }

            val first = seen.first()
            first.path shouldBe "/wd/hub/session"
            first.key shouldBe "key-123"
            first.uri shouldNotContain "key-123"
            first.body shouldContain "xenon:build"
            first.body shouldContain "nightly-7"
            refused.stackTraceToString() shouldNotContain "key-123"
        } finally {
            server.stop(0)
        }
    }
})
