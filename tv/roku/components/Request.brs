sub init()
    m.top.functionName = "runRequest"
end sub

sub runRequest()
    route = m.top.route
    if route = "update"
        m.top.reply = {ok: true, data: checkUpdates()}
        return
    end if
    if route = "server"
        section = createObject("roRegistrySection", "TruongFlix")
        m.top.reply = { route: route, ok: true, data: section.read("host") }
        return
    end if
    http = createObject("roUrlTransfer")
    port = createObject("roMessagePort")
    http.setMessagePort(port)
    http.setCertificatesFile("common:/certs/ca-bundle.crt")
    http.initClientCertificates()
    http.setUrl(m.top.host + "/api/" + route + m.top.query)
    if m.top.token <> "" then http.addHeader("X-TF-Token", m.top.token)
    http.addHeader("User-Agent", "TruongFlix Roku")
    http.addHeader("Content-Type", "application/json")
    http.retainBodyOnError(true)
    if m.top.body <> ""
        started = http.asyncPostFromString(m.top.body)
    else
        started = http.asyncGetToString()
    end if
    status = 0
    if started
        timeout = 35000
        if route = "progress" or route = "stop" then timeout = 8000
        event = wait(timeout, port)
        if type(event) = "roUrlEvent"
            status = event.getResponseCode()
            if status = 200
                data = parseJson(event.getString())
                if data <> invalid
                    ' Only remember a verified address, never the PIN, code or access tokens.
                    if route = "login"
                        section = createObject("roRegistrySection", "TruongFlix")
                        section.write("host", m.top.host)
                        section.flush()
                    end if
                    m.top.reply = {ok: true, data: data, route: route}
                    return
                end if
            end if
        end if
    end if
    http.asyncCancel()
    m.top.reply = {ok: false, route: route, status: status}
end sub

' Use a separate request with no server details or session headers.
function checkUpdates() as string
    section = createObject("roRegistrySection", "TruongFlix")
    now = createObject("roDateTime").asSeconds()
    age = now - val(section.read("checked"))
    if age < 0 or age >= 86400
        http = createObject("roUrlTransfer")
        port = createObject("roMessagePort")
        http.setMessagePort(port)
        http.setCertificatesFile("common:/certs/ca-bundle.crt")
        http.initClientCertificates()
        http.setUrl("https://github.com/iant4093/TruongFlix/releases/latest/download/tv-latest.json")
        if http.asyncGetToString()
            event = wait(8000, port)
            if type(event) = "roUrlEvent" and event.getResponseCode() = 200
                feed = parseJson(event.getString())
                if type(feed) = "roAssociativeArray" and getInterface(feed.version, "ifString") <> invalid
                    if createObject("roRegex", "^[0-9]+\.[0-9]+\.[0-9]+$", "").isMatch(feed.version)
                        section.write("available", feed.version)
                        section.write("checked", now.toStr())
                        section.flush()
                    end if
                end if
            else
                http.asyncCancel()
            end if
        end if
    end if
    latest = section.read("available")
    parts = latest.tokenize(".")
    if parts.count() <> 3 then return ""
    info = createObject("roAppInfo")
    fields = ["major_version", "minor_version", "build_version"]
    for i = 0 to 2
        current = val(info.getValue(fields[i]))
        if val(parts[i]) > current then return latest
        if val(parts[i]) < current then return ""
    end for
    return ""
end function
