' The registry belongs to the Task. Only the selected origin's token leaves
' it, never the entire list of credentials.
function serverBook() as object
    section = createObject("roRegistrySection","TruongFlix")
    entries = []
    raw = section.read("servers")
    if raw = ""
        legacy = section.read("host")
        if instr(1,legacy,"://") > 0
            host = addressFor(legacy)
            if host <> ""
                entries.push({host:host,token:section.read("session"),name:"",id:""})
                storeBook(entries)
            end if
        end if
        return entries
    end if
    saved = parseJson(raw)
    if type(saved) <> "roArray" then return entries
    for each row in saved
        if type(row) = "roAssociativeArray" and getInterface(row.host,"ifString") <> invalid
            if row.host <> "" and addressFor(row.host) = row.host and getInterface(row.token,"ifString") <> invalid
                if getInterface(row.name,"ifString") = invalid then row.name = ""
                if getInterface(row.id,"ifString") = invalid then row.id = ""
                entries.push(row)
            end if
        end if
    end for
    return entries
end function

sub storeBook(entries as object)
    section = createObject("roRegistrySection","TruongFlix")
    if section.write("servers",formatJson(entries))
        section.delete("host")
        section.delete("session")
        section.flush()
    end if
end sub

function serverNames(entries as object) as object
    names = []
    for each row in entries
        names.push({host:row.host,name:row.name,id:row.id,receive:row.receive<>false})
    end for
    return names
end function

function readServer(host as string, forget = false as boolean) as object
    entries = serverBook()
    current = {host:host,token:"",name:"",id:""}
    for i = 0 to entries.count()-1
        if entries[i].host = host or (host = "" and not forget)
            current = entries[i]
            if forget
                entries.delete(i)
                storeBook(entries)
            end if
            exit for
        end if
    end for
    current.servers = serverNames(entries)
    return current
end function

function rememberServer() as object
    current = {host:m.top.host,token:m.top.token,name:m.top.serverName,id:m.top.serverId,receive:true}
    entries = [current]
    for each row in serverBook()
        if row.host = current.host and row.id = current.id
            if row.quality <> invalid then current.quality = row.quality
            current.receive = row.receive <> false
        end if
        if row.host <> current.host and entries.count() < 8 then entries.push(row)
    end for
    storeBook(entries)
    return serverNames(entries)
end function

sub saveReceiver(enabled as boolean)
    entries = serverBook()
    for each row in entries
        if row.host = m.top.host then row.receive = enabled
    end for
    storeBook(entries)
end sub

sub forgetSession()
    entries = serverBook()
    for each row in entries
        if row.host = m.top.host and row.token = m.top.token and row.token <> ""
            row.token = ""
            storeBook(entries)
            return
        end if
    end for
end sub

' A TV's speakers need the same correction across servers. Quality overrides
' belong to one profile on one server. Subtitle offsets never enter the registry.
function devicePreferences() as object
    section = createObject("roRegistrySection","TruongFlix")
    delay = val(section.read("audioDelay"))
    if abs(delay) > 10 then delay = 0
    prefs = {audioDelay:delay}
    row = readServer(m.top.host)
    if type(row.quality) = "roAssociativeArray" then prefs.quality = row.quality[m.top.profileId.toStr()]
    return prefs
end function

sub saveDevicePreferences(prefs as object)
    section = createObject("roRegistrySection","TruongFlix")
    section.write("audioDelay",prefs.audioDelay.toStr())
    entries = serverBook()
    for each row in entries
        if row.host = m.top.host and row.id = m.top.serverId
            if type(row.quality) <> "roAssociativeArray" then row.quality = {}
            key = m.top.profileId.toStr()
            if prefs.quality = invalid then row.quality.delete(key) else row.quality[key] = prefs.quality
        end if
    end for
    storeBook(entries)
end sub
