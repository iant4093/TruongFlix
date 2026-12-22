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
        m.top.reply = { route: route, ok: true, data: {host:section.read("host"), token:section.read("session")} }
        return
    end if
    if route = "logout" then forgetSession()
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
    message = ""
    if started
        timeout = 35000
        if route = "progress" or route = "stop" then timeout = 8000
        if left(route,9) = "together/" then timeout = 6000
        if route = "logout" then timeout = 3000
        if route = "tv" then timeout = 338000
        if route = "play/next" then timeout = 170000
        event = wait(timeout, port)
        if type(event) = "roUrlEvent"
            status = event.getResponseCode()
            if (route = "tv" or left(route,9) = "profiles/") and status >= 400 and left(event.getString(),1) = "{"
                why = parseJson(event.getString())
                if why <> invalid and getInterface(why.error,"ifString") <> invalid then message = left(why.error,160)
            end if
            if status = 200
                data = parseJson(event.getString())
                if data <> invalid
                    ' Keep the device session bound to the server that issued it.
                    ' Profile unlocks, PINs and pairing codes are never persisted.
                    if route = "login" and getInterface(data.token,"ifString") <> invalid and data.token <> ""
                        section = createObject("roRegistrySection", "TruongFlix")
                        section.write("host", m.top.host)
                        section.write("session", data.token)
                        section.flush()
                    end if
                    if route = "tv" and data.state = "verify" and data.image <> invalid
                        bytes = createObject("roByteArray")
                        if len(data.image) < 160000
                            bytes.fromBase64String(data.image)
                            uri = "tmp:/verify-"+m.top.previewSlot.toStr()+".gif"
                            if bytes.count() > 0 and bytes.writeFile(uri) then data = {state:"verify",uri:uri}
                        end if
                    end if
                    if route = "play/preview"
                        bytes = createObject("roByteArray")
                        uri = "tmp:/preview-" + m.top.previewSlot.toStr() + ".jpg"
                        if data.jpeg <> invalid and len(data.jpeg) <= 220000
                            bytes.fromBase64String(data.jpeg)
                            if bytes.count() > 0 and bytes.writeFile(uri) then data = {uri:uri}
                        end if
                        if data.uri <> uri then data = {}
                    end if
                    m.top.reply = {ok: true, data: data, route: route}
                    return
                end if
            end if
        end if
    end if
    http.asyncCancel()
    if status = 401 then forgetSession()
    m.top.reply = {ok: false, route: route, status: status,message:message}
end sub

sub forgetSession()
    section = createObject("roRegistrySection", "TruongFlix")
    if section.read("host") = m.top.host and section.read("session") = m.top.token
        section.delete("session")
        section.flush()
    end if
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
