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
        m.top.reply = {route:route,ok:true,data:readServer(m.top.host)}
        return
    end if
    if route = "nearby"
        m.top.reply = {route:route,ok:true,data:nearbyServers()}
        return
    end if
    if route = "device"
        saveDevicePreferences(parseJson(m.top.body))
        return
    end if
    if route = "receive"
        saveReceiver(parseJson(m.top.body).receive)
        m.top.reply = {route:route,ok:true}
        return
    end if
    if route = "logout" then forgetSession()
    ' The poster cache keys by URI. Always use a new name, keeping one file.
    if route = "pair/start" and m.top.previewSlot > 1
        old = "tmp:/pair-"+(m.top.previewSlot-1).toStr()+".png"
        files = createObject("roFileSystem")
        if files.exists(old) then files.delete(old)
    end if
    host = m.top.host
    token = m.top.token
    if route = "forget"
        ' Delete locally even when the server is down. Revoke remotely
        ' only with the credential belonging to the forgotten origin.
        removed = readServer(m.top.query,true)
        if removed.token = ""
            m.top.reply = {route:"forget",ok:true}
            return
        end if
        host = removed.host
        token = removed.token
        route = "logout"
    end if
    http = createObject("roUrlTransfer")
    port = createObject("roMessagePort")
    http.setMessagePort(port)
    http.setCertificatesFile("common:/certs/ca-bundle.crt")
    http.initClientCertificates()
    http.addHeader("User-Agent", "TruongFlix Roku")
    http.addHeader("Content-Type", "application/json")
    query = m.top.query
    if m.top.route = "forget"
        query = ""
        if removed.id <> ""
            ' A host may have changed owners since this session was saved.
            http.setUrl(host + "/api/server/info")
            info = invalid
            if http.asyncGetToString()
                event = wait(3000,port)
                if type(event) = "roUrlEvent" and event.getResponseCode() = 200 then info = parseJson(event.getString())
            end if
            if not validServerInfo(info) or info.id <> removed.id
                http.asyncCancel()
                m.top.reply = {route:"forget",ok:true}
                return
            end if
        end if
    end if
    http.setUrl(host + "/api/" + route + query)
    if token <> "" then http.addHeader("X-TF-Token", token)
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
        if route = "profiles" or route = "login" then timeout = 8000
        if route = "server/info" then timeout = 3000
        if left(route,5) = "pair/" then timeout = 4000
        if left(route,8) = "players/" then timeout = 4000
        if route = "progress" or route = "stop" then timeout = 8000
        if left(route,9) = "together/" then timeout = 6000
        if route = "logout" then timeout = 3000
        if route = "tv" then timeout = 338000
        if route = "play/next" then timeout = 170000
        event = wait(timeout, port)
        if type(event) = "roUrlEvent"
            status = event.getResponseCode()
            if (route = "tv" or route = "admin/settings" or left(route,9) = "profiles/") and status >= 400 and left(event.getString(),1) = "{"
                why = parseJson(event.getString())
                if why <> invalid and getInterface(why.error,"ifString") <> invalid then message = left(why.error,160)
            end if
            if status = 200
                data = parseJson(event.getString())
                if route = "server/info" and not validServerInfo(data) then data = invalid
                if route = "login" and (type(data) <> "roAssociativeArray" or getInterface(data.token,"ifString") = invalid or data.token = "") then data = invalid
                if route = "profiles" and type(data) <> "roArray" then data = invalid
                if data <> invalid
                    ' Keep the device session bound to the server that issued it.
                    ' Profile unlocks, PINs and pairing codes are never persisted.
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
                    reply = {ok:true,data:data,route:m.top.route}
                    if route = "pair/start" and type(data) = "roAssociativeArray" and getInterface(data.code,"ifString") <> invalid
                        reply.qr = pairImage(data.code)
                    end if
                    if route = "profiles" and m.top.token <> "" then reply.servers = rememberServer()
                    if route = "library" then reply.device = devicePreferences()
                    m.top.reply = reply
                    return
                end if
            end if
        end if
    end if
    http.asyncCancel()
    if status = 401 and m.top.route <> "forget" then forgetSession()
    m.top.reply = {ok:false,route:m.top.route,status:status,message:message}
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
